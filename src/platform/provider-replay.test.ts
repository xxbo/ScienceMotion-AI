import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ProviderIngressReceipt, ProviderOutcome, ProviderPayloadIdentity } from "../contracts/provider-ingress";
import { createProviderIngress } from "./provider-ingress";
import { replayProviderInvocation } from "./provider-replay";

const pin = { id: "provider.offline", version: "1.0.0" };
const request = Uint8Array.of(0, 47, 0, 255);
const output = Uint8Array.of(201, 0, 16, 249, 33);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const identity = (bytes: Uint8Array): ProviderPayloadIdentity => ({ sha256: digest(bytes), byteLength: bytes.byteLength });
const success = (requestBytes = request, outputBytes = output) => ({
  schemaVersion: "1.0.0", invocationId: "550e8400-e29b-41d4-a716-446655440000", adapter: { ...pin }, attempted: true,
  request: identity(requestBytes), output: identity(outputBytes), outcome: { status: "succeeded" },
}) satisfies ProviderIngressReceipt;

function fixture(invoke: () => Uint8Array, maxCalls = 10) {
  return createProviderIngress({ adapterId: pin.id, adapterVersion: pin.version, timeoutMs: 2_000,
    maxRequestBytes: 1024, maxResponseBytes: 1024, maxConcurrentCalls: 1, maxCalls }, [{ ...pin, invoke }]);
}

type ReplayInput = Parameters<typeof replayProviderInvocation>[0];
type RejectionCode = Extract<ReturnType<typeof replayProviderInvocation>, { status: "rejected" }>["code"];
const input = (changes: Partial<ReplayInput> = {}): ReplayInput => ({ receipt: success(), adapter: pin, request, output, ...changes });
function rejects(changes: Partial<ReplayInput>, code: RejectionCode) {
  assert.deepEqual(replayProviderInvocation(input(changes)), { status: "rejected", code });
}

test("replay reads only the provided byte views, makes independent copies, and never reinvokes the adapter", async () => {
  let calls = 0;
  const ingress = fixture(() => { calls++; return output; });
  const original = await ingress.invoke(request);
  assert.ok(original.output);
  const receipt = JSON.parse(JSON.stringify(original.receipt)) as ProviderIngressReceipt;
  const redeliveredRequest = Buffer.from([1, ...request, 2]).subarray(1, -1);
  const redeliveredOutput = Uint8Array.of(3, ...original.output, 4).subarray(1, -1);
  const material = input({ receipt, request: redeliveredRequest, output: redeliveredOutput });
  const first = replayProviderInvocation(material), repeat = replayProviderInvocation(material);
  assert.deepEqual(first, { status: "replayed", receipt: original.receipt, output });
  assert.deepEqual(repeat, first);
  assert.ok(first.status === "replayed" && first.output);
  assert.ok(repeat.status === "replayed" && repeat.output);
  assert.notEqual(first.receipt, receipt);
  for (const key of ["adapter", "request", "output", "outcome"] as const)
    assert.notEqual(first.receipt[key], receipt[key], `receipt.${key} must be copied`);
  assert.notEqual(first.output.buffer, redeliveredOutput.buffer);
  assert.notEqual(first.output.buffer, repeat.output.buffer);
  redeliveredOutput.fill(0);
  receipt.adapter.id = "provider.changed";
  receipt.request!.sha256 = "0".repeat(64);
  assert.deepEqual(first, { status: "replayed", receipt: original.receipt, output });
  first.receipt.output!.byteLength = 0;
  first.output.fill(0);
  assert.deepEqual(repeat, { status: "replayed", receipt: original.receipt, output });
  assert.equal(calls, 1);
});

test("an exact adapter version, request digest and request byte length are required", () => {
  const receipt = success();
  rejects({ adapter: { ...pin, version: "1.0.1" } }, "PROVIDER_REPLAY_ADAPTER_MISMATCH");
  rejects({ adapter: { ...pin, id: "provider.other" } }, "PROVIDER_REPLAY_ADAPTER_MISMATCH");
  rejects({ request: Uint8Array.of(0, 47, 0, 254) }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
  rejects({ request: request.subarray(1) }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
  rejects({ receipt: { ...receipt, request: { ...receipt.request, sha256: "0".repeat(64) } } }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
  rejects({ receipt: { ...receipt, request: { ...receipt.request, byteLength: receipt.request.byteLength + 1 } } },
    "PROVIDER_REPLAY_REQUEST_MISMATCH");
});

test("successful replay needs separate output bytes that match both the recorded digest and length", () => {
  const receipt = success();
  rejects({ output: undefined }, "PROVIDER_REPLAY_OUTPUT_MISSING");
  rejects({ output: Uint8Array.of(201, 0, 16, 249, 34) }, "PROVIDER_REPLAY_OUTPUT_MISMATCH");
  rejects({ output: output.subarray(0, -1) }, "PROVIDER_REPLAY_OUTPUT_MISMATCH");
  rejects({ receipt: { ...receipt, output: { ...receipt.output, sha256: "0".repeat(64) } } }, "PROVIDER_REPLAY_OUTPUT_MISMATCH");
  rejects({ receipt: { ...receipt, output: { ...receipt.output, byteLength: receipt.output.byteLength + 1 } } },
    "PROVIDER_REPLAY_OUTPUT_MISMATCH");

  const empty = new Uint8Array();
  const emptyReceipt = success(empty, empty);
  assert.deepEqual(replayProviderInvocation(input({ receipt: emptyReceipt, request: empty, output: empty })),
    { status: "replayed", receipt: emptyReceipt, output: empty });
});

test("replay rejects non-byte-array views, detached views, and spoofing without trusting shadowed sizes", () => {
  const cast = (value: unknown) => value as Uint8Array;
  const detached = Uint8Array.from(request);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  for (const view of [detached, new DataView(request.buffer), Uint8ClampedArray.from(request), Uint16Array.from(request),
    { ...request, byteLength: request.byteLength, [Symbol.toStringTag]: "Uint8Array" }]) {
    rejects({ request: cast(view) }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
    rejects({ output: cast(view) }, "PROVIDER_REPLAY_OUTPUT_MISMATCH");
  }
  let observed = false;
  const shadowed = Object.defineProperty(Uint8Array.from(request), "byteLength", {
    get: () => { observed = true; throw new Error("not an intrinsic view size"); },
  });
  assert.deepEqual(replayProviderInvocation(input({ request: shadowed })), { status: "replayed", receipt: success(), output });
  assert.equal(observed, false);
});

test("only strict ingress receipts replay, never embedded payloads, hints or errors", () => {
  const receipt = success();
  const { output: _output, ...missingOutputIdentity } = receipt;
  const { request: _request, ...missingRequestIdentity } = receipt;
  const invalid: unknown[] = [
    null, undefined, [], "receipt-as-text", {},
    { ...receipt, schemaVersion: "2.0.0" },
    { ...receipt, invocationId: "550e8400-e29b-11d4-a716-446655440000" },
    { ...receipt, adapter: { ...pin, version: "1.0.0\n" } },
    { ...receipt, adapter: { ...pin, credentials: "not-in-a-receipt" } },
    { ...receipt, payload: output },
    { ...receipt, request: { ...receipt.request, bytes: request } },
    { ...receipt, output: { ...receipt.output, bytes: [...output] } },
    { ...receipt, output },
    { ...receipt, output: { ...receipt.output, byteLength: Number.MAX_SAFE_INTEGER + 1 } },
    { ...receipt, request: { ...receipt.request, sha256: digest(request).toUpperCase() } },
    { ...receipt, outcome: { status: "failed", code: "PROVIDER_FAILURE", error: "not-in-a-receipt" } },
    { ...receipt, outcome: { status: "timed-out", code: "PROVIDER_CANCELLED" } },
    { ...receipt, outcome: { status: "succeeded", code: "PROVIDER_FAILURE" } },
    { ...receipt, attempted: false }, missingOutputIdentity, missingRequestIdentity,
  ];
  for (const malformed of invalid) rejects({ receipt: malformed }, "PROVIDER_REPLAY_RECEIPT_INVALID");
});

test("accessors, proxies, symbols, hidden fields and inherited receipt properties are rejected as data", () => {
  const receipt = success();
  let observed = false;
  const accessor = Object.defineProperty({ ...receipt.request }, "sha256", { enumerable: true,
    get: () => { observed = true; throw new Error("raw provider error must not surface"); } });
  const proxy = new Proxy(receipt, { ownKeys: () => { observed = true; throw new Error("proxy must not be touched"); } });
  for (const malformed of [
    { ...receipt, request: accessor }, proxy,
    { ...receipt, [Symbol("not-in-schema")]: "hidden" },
    Object.defineProperty({ ...receipt }, "hidden", { value: true }),
    Object.assign(Object.create({ hidden: true }), receipt),
  ]) rejects({ receipt: malformed }, "PROVIDER_REPLAY_RECEIPT_INVALID");
  assert.equal(observed, false);
});

function outcomeReceipt(outcome: Exclude<ProviderOutcome, { status: "succeeded" }>, attempted: boolean, hashed: boolean): ProviderIngressReceipt {
  const { output: _output, request: hashedRequest, ...header } = success();
  return { ...header, outcome, attempted, ...(hashed ? { request: hashedRequest } : {}) };
}

test("failure, cancellation, timeout and bounded-ingress rejections replay only their typed recorded outcomes", async () => {
  const privateError = "an adapter error with private details";
  const ingress = fixture(() => { throw new Error(privateError); }, 1);
  const failed = await ingress.invoke(request), limited = await ingress.invoke(request);
  assert.deepEqual(failed.receipt.outcome, { status: "failed", code: "PROVIDER_FAILURE" });
  assert.deepEqual(limited.receipt.outcome, { status: "rejected", code: "PROVIDER_CALL_LIMIT" });
  const receipts = [failed.receipt, limited.receipt,
    outcomeReceipt({ status: "failed", code: "PROVIDER_RESPONSE_INVALID" }, true, true),
    outcomeReceipt({ status: "failed", code: "PROVIDER_RESPONSE_LIMIT" }, true, true),
    outcomeReceipt({ status: "cancelled", code: "PROVIDER_CANCELLED" }, true, true),
    outcomeReceipt({ status: "timed-out", code: "PROVIDER_DEADLINE" }, true, true),
    outcomeReceipt({ status: "rejected", code: "PROVIDER_BUSY" }, false, true),
  ];
  for (const receipt of receipts) {
    const replay = replayProviderInvocation(input({ receipt, output: undefined }));
    assert.deepEqual(replay, { status: "replayed", receipt });
    assert.ok(!JSON.stringify(replay).includes(privateError));
    assert.equal(Object.hasOwn(replay, "output"), false);
    rejects({ receipt, output: new Uint8Array() }, "PROVIDER_REPLAY_OUTPUT_UNEXPECTED");
    rejects({ receipt, output: undefined, request: new Uint8Array() }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
  }
});

test("valid pre-dispatch receipts without request identity cannot be replayed", () => {
  for (const outcome of [
    { status: "rejected", code: "PROVIDER_REQUEST_INVALID" },
    { status: "rejected", code: "PROVIDER_REQUEST_LIMIT" },
    { status: "cancelled", code: "PROVIDER_CANCELLED" },
  ] as const) {
    rejects({ receipt: outcomeReceipt(outcome, false, false), output: undefined }, "PROVIDER_REPLAY_REQUEST_UNVERIFIABLE");
    rejects({ receipt: outcomeReceipt(outcome, false, true), output: undefined }, "PROVIDER_REPLAY_RECEIPT_INVALID");
  }
});
