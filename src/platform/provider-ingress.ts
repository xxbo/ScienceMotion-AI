import { createHash, randomUUID } from "node:crypto";
import type { ProviderAdapter, ProviderIngress, ProviderIngressConfig,
  ProviderIngressReceipt, ProviderIngressResult, ProviderOutcome, ProviderPayloadIdentity } from "../contracts/provider-ingress";
import { abortable } from "./abortable";

export class ProviderIngressConfigError extends Error {
  readonly code = "PROVIDER_CONFIG_INVALID";
  constructor(message: string) { super(message); this.name = "ProviderIngressConfigError"; }
}

const fields = ["adapterId", "adapterVersion", "timeoutMs", "maxRequestBytes", "maxResponseBytes", "maxCalls", "maxConcurrentCalls"] as const;
const knownFields = new Set<string>(fields);
const validId = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 96 && /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*(?![\s\S])/.test(value);
const validVersion = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 64 && /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?![\s\S])/.test(value);

function configCheck(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ProviderIngressConfigError(message);
}
function readConfig(value: ProviderIngressConfig) {
  configCheck(value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
    "Expected a plain provider configuration");
  const keys = Reflect.ownKeys(value);
  configCheck(keys.length === fields.length && keys.every(key => typeof key === "string" && knownFields.has(key)),
    "Provider configuration fields do not match the ingress contract");
  const entries = fields.map(key => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    configCheck(property && property.enumerable && Object.hasOwn(property, "value"), "Provider configuration must contain data fields");
    return [key, property.value] as const;
  });
  const config = Object.fromEntries(entries) as ProviderIngressConfig;
  configCheck(validId(config.adapterId) && validVersion(config.adapterVersion), "Expected an exact adapter identity and version");
  for (const key of fields.slice(2)) {
    const number = config[key];
    configCheck(typeof number === "number" && Number.isSafeInteger(number) && number > 0, "Expected positive integral provider limits");
  }
  configCheck(config.timeoutMs <= 2_147_483_647, "Provider deadline exceeds the timer range");
  return config;
}
function selectAdapter(config: ProviderIngressConfig, adapters: readonly ProviderAdapter[]) {
  configCheck(Array.isArray(adapters), "Expected a trusted adapter list");
  const identities = new Set<string>();
  let selected: ProviderAdapter["invoke"] | undefined;
  for (const adapter of adapters) {
    const { id, version, invoke } = adapter ?? {};
    configCheck(validId(id) && validVersion(version) && typeof invoke === "function", "Invalid trusted adapter registration");
    const key = id + "@" + version;
    configCheck(!identities.has(key), "Duplicate trusted adapter identity and version");
    identities.add(key);
    if (id === config.adapterId && version === config.adapterVersion) selected = invoke.bind(adapter);
  }
  configCheck(selected, "Configured adapter identity and version are not registered");
  return selected;
}
function identity(bytes: Uint8Array): ProviderPayloadIdentity {
  return { sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength };
}
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayKind = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
function snapshotBytes(value: unknown, limit: number) {
  try {
    if (typedArrayKind.call(value) !== "Uint8Array") return { state: "invalid" } as const;
    // Use the actual view size, not a getter an adapter might have put on a subclass.
    if (typedByteLength.call(value) > limit) return { state: "limit" } as const;
    const bytes = new Uint8Array(value as Uint8Array);
    return bytes.byteLength > limit ? { state: "limit" } as const : { state: "copied", bytes } as const;
  } catch { return { state: "invalid" } as const; } // A detached or unusable view is not a payload.
}
const cancelled = { status: "cancelled", code: "PROVIDER_CANCELLED" } as const;
const deadline = { status: "timed-out", code: "PROVIDER_DEADLINE" } as const;
type Stop = typeof cancelled | typeof deadline;

/** Standalone ingress for trusted application code. It neither chooses a vendor per request nor publishes output. */
export function createProviderIngress(value: ProviderIngressConfig, adapters: readonly ProviderAdapter[]): ProviderIngress {
  let config: ProviderIngressConfig, invokeAdapter: ProviderAdapter["invoke"];
  try {
    config = readConfig(value);
    invokeAdapter = selectAdapter(config, adapters);
  } catch (error) {
    if (error instanceof ProviderIngressConfigError) throw error;
    throw new ProviderIngressConfigError("Provider configuration or registration could not be read");
  }

  let attempts = 0, active = 0;
  return {
    async invoke(request, options): Promise<ProviderIngressResult> {
      const invocationId = randomUUID(), signal = options?.signal;
      let requestIdentity: ProviderPayloadIdentity | undefined, attempted = false;
      const finish = (outcome: ProviderOutcome, output?: Uint8Array, outputIdentity?: ProviderPayloadIdentity): ProviderIngressResult => {
        const receipt: ProviderIngressReceipt = {
          schemaVersion: "1.0.0", invocationId, adapter: { id: config.adapterId, version: config.adapterVersion }, attempted,
          ...(requestIdentity ? { request: requestIdentity } : {}), ...(outputIdentity ? { output: outputIdentity } : {}), outcome: { ...outcome },
        };
        return output ? { receipt, output } : { receipt };
      };

      if (signal !== undefined && !(signal instanceof AbortSignal)) return finish({ status: "rejected", code: "PROVIDER_REQUEST_INVALID" });
      if (signal?.aborted) return finish(cancelled);
      // Snapshot bytes before the adapter can mutate them or yield control back to the caller.
      const input = snapshotBytes(request, config.maxRequestBytes);
      if (input.state === "invalid") return finish({ status: "rejected", code: "PROVIDER_REQUEST_INVALID" });
      if (input.state === "limit") return finish({ status: "rejected", code: "PROVIDER_REQUEST_LIMIT" });
      const payload = input.bytes;
      requestIdentity = identity(payload);
      if (attempts >= config.maxCalls) return finish({ status: "rejected", code: "PROVIDER_CALL_LIMIT" });
      if (active >= config.maxConcurrentCalls) return finish({ status: "rejected", code: "PROVIDER_BUSY" });

      attempted = true;
      attempts++;
      active++;
      const controller = new AbortController(), expires = performance.now() + config.timeoutMs;
      let stopped: Stop | undefined;
      const stop = (reason: Stop) => {
        if (stopped) return;
        stopped = reason;
        controller.abort(reason.code);
      };
      const onCancel = () => stop(performance.now() >= expires ? deadline : cancelled);
      const timer = setTimeout(() => stop(deadline), config.timeoutMs);
      signal?.addEventListener("abort", onCancel, { once: true });
      const detectStop = () => {
        // A delayed timer must not let an already overdue response become a success.
        if (performance.now() >= expires) stop(deadline);
        return stopped;
      };
      // Release the slot only on actual adapter settlement. A caller-facing deadline is not
      // proof that an uncooperative adapter stopped, and both late resolve and reject are observed.
      const work = (async () => invokeAdapter(payload, controller.signal))();
      const release = () => { active--; };
      void work.then(release, release);
      try {
        const response = await abortable(controller.signal, () => work);
        const stoppedAfterCall = detectStop();
        if (stoppedAfterCall) return finish(stoppedAfterCall);
        const result = snapshotBytes(response, config.maxResponseBytes);
        if (result.state !== "copied") return finish(detectStop() ??
          { status: "failed", code: result.state === "invalid" ? "PROVIDER_RESPONSE_INVALID" : "PROVIDER_RESPONSE_LIMIT" });
        const output = result.bytes, outputIdentity = identity(output);
        const stoppedAfterCopy = detectStop();
        return stoppedAfterCopy ? finish(stoppedAfterCopy) : finish({ status: "succeeded" }, output, outputIdentity);
      } catch {
        return finish(detectStop() ?? { status: "failed", code: "PROVIDER_FAILURE" });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onCancel);
      }
    },
  };
}
