import { createHash } from "node:crypto";
import { types } from "node:util";
import Ajv from "ajv";
import receiptSchema from "../../schemas/provider-ingress-receipt.schema.json";
import type { ProviderIngressReceipt, ProviderPayloadIdentity } from "../contracts/provider-ingress";
import type { ProviderReplayInput, ProviderReplayRejection, ProviderReplayResult } from "../contracts/provider-replay";

const validate = new Ajv({ strict: true, ownProperties: true }).compile<ProviderIngressReceipt>(receiptSchema);
const nativeByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;

type Data = string | number | boolean | null | { [key: string]: Data };

/** Read only JSON-like own data. Receipts consist of a small envelope and flat nested records. */
function copyData(value: unknown, depth: number): Data {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value !== "object" || depth < 0 || types.isProxy(value)) throw new Error();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error();
  const keys = Reflect.ownKeys(value);
  if (keys.length > (depth === 0 ? 2 : 7)) throw new Error();
  const entries = keys.map(key => {
    if (typeof key !== "string") throw new Error();
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new Error();
    return [key, copyData(property.value, depth - 1)] as const;
  });
  return Object.fromEntries(entries);
}

function decodeReceipt(value: unknown): ProviderIngressReceipt | undefined {
  try {
    const data = copyData(value, 1);
    return validate(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

function matchBytes(value: unknown, identity: ProviderPayloadIdentity): Uint8Array | undefined {
  try {
    if (!types.isUint8Array(value) || nativeByteLength.call(value) !== identity.byteLength) return;
    const snapshot = new Uint8Array(value);
    if (snapshot.byteLength !== identity.byteLength) return;
    if (createHash("sha256").update(snapshot).digest("hex") === identity.sha256) return snapshot;
  } catch {
    // A detached or otherwise unusable view does not match the recorded bytes.
  }
}

function reject(code: ProviderReplayRejection): ProviderReplayResult { return { status: "rejected", code }; }

/** Verify an offline recording. This function has no provider, storage, or project authority. */
export function replayProviderInvocation(input: ProviderReplayInput): ProviderReplayResult {
  const receipt = decodeReceipt(input.receipt);
  if (!receipt) return reject("PROVIDER_REPLAY_RECEIPT_INVALID");
  if (receipt.adapter.id !== input.adapter?.id || receipt.adapter.version !== input.adapter?.version) {
    return reject("PROVIDER_REPLAY_ADAPTER_MISMATCH");
  }
  if (!receipt.request) return reject("PROVIDER_REPLAY_REQUEST_UNVERIFIABLE");
  if (!matchBytes(input.request, receipt.request)) return reject("PROVIDER_REPLAY_REQUEST_MISMATCH");

  const output = input.output;
  if (!receipt.output) {
    return output === undefined ? { status: "replayed", receipt } : reject("PROVIDER_REPLAY_OUTPUT_UNEXPECTED");
  }
  if (output === undefined) return reject("PROVIDER_REPLAY_OUTPUT_MISSING");
  const snapshot = matchBytes(output, receipt.output);
  return snapshot ? { status: "replayed", receipt, output: snapshot } : reject("PROVIDER_REPLAY_OUTPUT_MISMATCH");
}
