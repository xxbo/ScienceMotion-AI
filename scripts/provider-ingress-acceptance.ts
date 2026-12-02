import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import Ajv from "ajv";
import schema from "../schemas/provider-ingress-receipt.schema.json";
import type {
  ProviderAdapter, ProviderIngressConfig, ProviderIngressReceipt, ProviderIngressResult, ProviderOutcome,
} from "../src/contracts/provider-ingress";

const output = resolve("out/provider-ingress-evidence");
const files = ["evidence.json", "receipts.json"];
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const encode = (value: string) => new TextEncoder().encode(value);
const marker = {
  request: "fixture/private-request/缓存😀",
  response: "fixture/private-response/字幕🚀",
  credential: "fixture/private-credential/never-copy",
  failure: "fixture/private-provider-error/敏感",
  cancel: "fixture/private-cancel-reason/取消",
  lateSuccess: "fixture/private-late-response/迟到",
  lateFailure: "fixture/private-late-error/body",
};
const request = encode(marker.request), response = encode(marker.response);
const fingerprint = (bytes: Uint8Array) => ({
  sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength,
});
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const selection = { id: "offline.fixture", version: "1.4.0" };
const config: ProviderIngressConfig = {
  adapterId: selection.id, adapterVersion: selection.version, timeoutMs: 5000,
  maxRequestBytes: request.byteLength, maxResponseBytes: response.byteLength, maxCalls: 2, maxConcurrentCalls: 1,
};

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Offline acceptance wait exceeded its limit")), 8000);
  });
  try { return await Promise.race([work, guard]); }
  finally { clearTimeout(timer); }
}

const receipts: { scenario: string; receipt: ProviderIngressReceipt }[] = [];
const report: Record<string, unknown> = {
  schemaVersion: "1.0.0", status: "running",
  scope: "Offline ingress acceptance with local test doubles only. No live provider, network adapter, rendered output, or durable replay.",
};
const configRejections: { scenario: string; code: "PROVIDER_CONFIG_INVALID" }[] = [];
const adapterDispatches = {
  selected: 0, unselected: 0, oversizedResponse: 0, invalidResponse: 0, failure: 0,
  preCancel: 0, activeCancel: 0, deadline: 0,
};
const validateReceipt = new Ajv({ strict: true }).compile(schema);
let phase = "setup";
let observedFetchAttempts = 0;
const originalFetch = globalThis.fetch;

function record(scenario: string, result: ProviderIngressResult, outcome: ProviderOutcome, attempted: boolean,
  input?: Uint8Array, acceptedOutput?: Uint8Array) {
  const receipt = result.receipt;
  assert.equal(validateReceipt(receipt), true, "Receipt must validate against the strict schema");
  assert.deepEqual(receipt.adapter, selection);
  assert.deepEqual(receipt.outcome, outcome);
  assert.equal(receipt.attempted, attempted);
  if (input === undefined) assert.equal(Object.hasOwn(receipt, "request"), false);
  else assert.deepEqual(receipt.request, fingerprint(input));
  if (acceptedOutput === undefined) {
    assert.equal(Object.hasOwn(receipt, "output"), false);
    assert.equal(Object.hasOwn(result, "output"), false);
  } else {
    assert.deepEqual(receipt.output, fingerprint(acceptedOutput));
    assert.ok(result.output && sameBytes(result.output, acceptedOutput), "Accepted output must match its identity");
  }
  receipts.push({ scenario, receipt });
}

await mkdir(output, { recursive: true });
await Promise.all(files.map(file => rm(join(output, file), { force: true })));

try {
  report.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  globalThis.fetch = async () => {
    observedFetchAttempts++;
    throw new Error("Offline acceptance does not allow fetch");
  };
  const { createProviderIngress } = await import("../src/platform/provider-ingress");
  const selectedResponse = Uint8Array.from(response);
  const chosen: ProviderAdapter = {
    ...selection,
    invoke(bytes, signal) {
      adapterDispatches.selected++;
      assert.equal(signal.aborted, false, "An admitted adapter signal must not start cancelled");
      assert.ok(bytes !== request && sameBytes(bytes, request), "Adapter must receive a detached request snapshot");
      bytes[0] ^= 1;
      return selectedResponse;
    },
  };
  const unauthorized = () => {
    adapterDispatches.unselected++;
    throw new Error(marker.failure);
  };
  const registry = [
    { id: selection.id, version: "1.3.0", invoke: unauthorized },
    { id: "offline.other", version: selection.version, invoke: unauthorized },
    chosen,
  ];

  phase = "invalid-configurations";
  const invalid: [string, ProviderIngressConfig][] = [
    ["unknown-adapter", { ...config, adapterId: "offline.missing" }],
    ["unknown-version", { ...config, adapterVersion: "1.5.0" }],
    ["zero-timeout", { ...config, timeoutMs: 0 }],
    ["overflowing-timeout", { ...config, timeoutMs: 2147483648 }],
    ["invalid-byte-limit", { ...config, maxResponseBytes: 1.5 }],
    ["zero-call-budget", { ...config, maxCalls: 0 }],
    ["zero-concurrency", { ...config, maxConcurrentCalls: 0 }],
  ];
  for (const [scenario, policy] of invalid) {
    assert.throws(() => createProviderIngress(policy, registry), { code: "PROVIDER_CONFIG_INVALID" });
    configRejections.push({ scenario, code: "PROVIDER_CONFIG_INVALID" });
  }
  assert.equal(adapterDispatches.selected + adapterDispatches.unselected, 0);

  phase = "selection-byte-and-call-limits";
  const ingress = createProviderIngress({ ...config, maxCalls: 1 }, registry);
  const oversizedRequest = new Uint8Array(request.byteLength + 1);
  oversizedRequest.set(request);
  record("oversized-request", await within(ingress.invoke(oversizedRequest)),
    { status: "rejected", code: "PROVIDER_REQUEST_LIMIT" }, false);
  record("invalid-request", await within(ingress.invoke(marker.request as unknown as Uint8Array)),
    { status: "rejected", code: "PROVIDER_REQUEST_INVALID" }, false);
  assert.equal(adapterDispatches.selected + adapterDispatches.unselected, 0);
  const success = await within(ingress.invoke(request));
  record("selected-success", success, { status: "succeeded" }, true, request, response);
  assert.ok(sameBytes(request, encode(marker.request)), "Adapter writes must not mutate the original request");
  selectedResponse[0] ^= 1;
  assert.ok(success.output && sameBytes(success.output, response), "Adapter writes must not mutate accepted output");
  record("exhausted-call-budget", await within(ingress.invoke(request)),
    { status: "rejected", code: "PROVIDER_CALL_LIMIT" }, false, request);
  assert.equal(adapterDispatches.selected, 1);
  assert.equal(adapterDispatches.unselected, 0);

  phase = "invalid-output-and-redacted-provider-error";
  const overResponse = createProviderIngress(config, [{
    ...selection,
    async invoke() {
      adapterDispatches.oversizedResponse++;
      const large = new Uint8Array(response.byteLength + 1);
      large.set(response);
      return large;
    },
  }]);
  record("oversized-response", await within(overResponse.invoke(request)),
    { status: "failed", code: "PROVIDER_RESPONSE_LIMIT" }, true, request);
  const invalidResponse = createProviderIngress(config, [{
    ...selection,
    invoke() {
      adapterDispatches.invalidResponse++;
      return { body: marker.response, header: marker.credential } as unknown as Uint8Array;
    },
  }]);
  record("invalid-response", await within(invalidResponse.invoke(request)),
    { status: "failed", code: "PROVIDER_RESPONSE_INVALID" }, true, request);
  const failedProvider = createProviderIngress(config, [{
    ...selection,
    async invoke() {
      adapterDispatches.failure++;
      throw new Error(marker.failure, { cause: new Error(marker.credential) });
    },
  }]);
  record("provider-failure", await within(failedProvider.invoke(request)),
    { status: "failed", code: "PROVIDER_FAILURE" }, true, request);
  assert.equal(adapterDispatches.oversizedResponse, 1);
  assert.equal(adapterDispatches.invalidResponse, 1);
  assert.equal(adapterDispatches.failure, 1);

  phase = "pre-cancel-does-not-dispatch";
  const cancelled = new AbortController();
  cancelled.abort(new Error(marker.cancel));
  const preCancel = createProviderIngress({ ...config, maxCalls: 1 }, [{
    ...selection,
    async invoke() { adapterDispatches.preCancel++; return response; },
  }]);
  record("pre-cancel", await within(preCancel.invoke(request, { signal: cancelled.signal })),
    { status: "cancelled", code: "PROVIDER_CANCELLED" }, false);
  assert.equal(adapterDispatches.preCancel, 0);
  record("post-pre-cancel-success", await within(preCancel.invoke(request)),
    { status: "succeeded" }, true, request, response);
  assert.equal(adapterDispatches.preCancel, 1);

  phase = "active-cancel-holds-slot-and-discards-late-success";
  const cancelEntered = deferred<AbortSignal>(), lateSuccess = deferred<Uint8Array>();
  const active = new AbortController();
  const cancellable = createProviderIngress(config, [{
    ...selection,
    invoke(_bytes, signal) {
      if (++adapterDispatches.activeCancel === 1) {
        cancelEntered.resolve(signal);
        return lateSuccess.promise;
      }
      return response;
    },
  }]);
  const activeCall = cancellable.invoke(request, { signal: active.signal });
  const providerCancelSignal = await within(cancelEntered.promise);
  active.abort(new Error(marker.cancel));
  const cancelledCall = await within(activeCall);
  assert.equal(providerCancelSignal.aborted, true);
  record("active-cancel", cancelledCall, { status: "cancelled", code: "PROVIDER_CANCELLED" }, true, request);
  const cancelReceiptBefore = serialize(cancelledCall.receipt);
  record("busy-after-cancel", await within(cancellable.invoke(request)),
    { status: "rejected", code: "PROVIDER_BUSY" }, false, request);
  assert.equal(adapterDispatches.activeCancel, 1);
  lateSuccess.resolve(encode(marker.lateSuccess));
  await yieldTurn();
  assert.equal(serialize(cancelledCall.receipt), cancelReceiptBefore);
  assert.equal(Object.hasOwn(cancelledCall, "output"), false);
  record("after-late-success", await within(cancellable.invoke(request)), { status: "succeeded" }, true, request, response);
  assert.equal(adapterDispatches.activeCancel, 2);

  phase = "deadline-holds-slot-and-observes-late-rejection";
  const deadlineEntered = deferred<AbortSignal>(), lateRejection = deferred<Uint8Array>();
  const bounded = createProviderIngress({ ...config, timeoutMs: 100 }, [{
    ...selection,
    invoke(_bytes, signal) {
      if (++adapterDispatches.deadline === 1) {
        deadlineEntered.resolve(signal);
        return lateRejection.promise;
      }
      return response;
    },
  }]);
  const abandoned = bounded.invoke(request);
  const providerDeadlineSignal = await within(deadlineEntered.promise);
  const expired = await within(abandoned);
  assert.equal(providerDeadlineSignal.aborted, true);
  record("deadline", expired, { status: "timed-out", code: "PROVIDER_DEADLINE" }, true, request);
  const deadlineReceiptBefore = serialize(expired.receipt);
  record("busy-after-deadline", await within(bounded.invoke(request)),
    { status: "rejected", code: "PROVIDER_BUSY" }, false, request);
  assert.equal(adapterDispatches.deadline, 1);
  let lateUnhandledRejections = 0;
  const countUnhandled = () => { lateUnhandledRejections++; };
  process.on("unhandledRejection", countUnhandled);
  try {
    lateRejection.reject(new Error(marker.lateFailure, { cause: new Error(marker.credential) }));
    await yieldTurn();
    await yieldTurn();
  } finally { process.off("unhandledRejection", countUnhandled); }
  assert.equal(lateUnhandledRejections, 0);
  assert.equal(serialize(expired.receipt), deadlineReceiptBefore);
  assert.equal(Object.hasOwn(expired, "output"), false);
  record("after-late-rejection", await within(bounded.invoke(request)), { status: "succeeded" }, true, request, response);
  assert.equal(adapterDispatches.deadline, 2);

  phase = "receipt-schema-and-redaction";
  const successReceipt = success.receipt;
  assert.equal(validateReceipt({ ...successReceipt, rawOutput: marker.response }), false);
  assert.equal(validateReceipt({ ...expired.receipt, output: successReceipt.output }), false);
  assert.equal(validateReceipt({ ...expired.receipt, outcome: { ...expired.receipt.outcome, reason: marker.failure } }), false);
  assert.equal(new Set(receipts.map(({ receipt }) => receipt.invocationId)).size, receipts.length);
  assert.equal(observedFetchAttempts, 0);
  const outcomeCounts: Record<ProviderOutcome["status"], number> = {
    succeeded: 0, rejected: 0, failed: 0, cancelled: 0, "timed-out": 0,
  };
  for (const { receipt } of receipts) outcomeCounts[receipt.outcome.status]++;
  assert.deepEqual(outcomeCounts, { succeeded: 4, rejected: 5, failed: 3, cancelled: 2, "timed-out": 1 });
  const passingReport = {
    ...report, status: "passed", receiptCount: receipts.length, outcomeCounts, configRejections, adapterDispatches, observedFetchAttempts,
    checks: { exactIdentity: true, detachedInputAndOutput: true, noRetry: true, preCancelNoDispatch: true,
      lateSuccessDiscarded: true, lateRejectionObserved: true, slotHeldUntilSettlement: true,
      receiptSchemaStrict: true, receiptRedaction: true },
  };
  const archived = serialize([passingReport, receipts]);
  for (const secret of Object.values(marker)) assert.equal(archived.includes(secret), false, "An archive contains an unredacted canary");
  await writeFile(join(output, "receipts.json"), serialize(receipts));
  Object.assign(report, passingReport);
  console.log("Verified offline provider selection, bounded calls, deadline and cancellation, and strictly redacted receipts.");
} catch {
  // Never write an adapter error, assertion payload, abort reason, or body to the evidence on failure.
  Object.assign(report, { status: "failed", phase });
  throw new Error("Offline provider ingress acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  await writeFile(join(output, "evidence.json"), serialize(report));
}
