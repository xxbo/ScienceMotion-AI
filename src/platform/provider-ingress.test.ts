import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import Ajv from "ajv";
import receiptSchema from "../../schemas/provider-ingress-receipt.schema.json";
import type { ProviderAdapter, ProviderIngressConfig, ProviderIngressResult, ProviderOutcome } from "../contracts/provider-ingress";
import { createProviderIngress } from "./provider-ingress";

const validateReceipt = new Ajv({ strict: true }).compile(receiptSchema);
const adapterId = "provider.offline";
const version = "1.0.0";
const request = Buffer.from("缓存");
const response = Buffer.from("离线结果");

function config(changes: Partial<ProviderIngressConfig> = {}): ProviderIngressConfig {
  return { adapterId, adapterVersion: version, timeoutMs: 2_000, maxRequestBytes: 1024, maxResponseBytes: 1024,
    maxCalls: 10, maxConcurrentCalls: 1, ...changes };
}

function adapter(invoke: ProviderAdapter["invoke"], changes: Partial<Pick<ProviderAdapter, "id" | "version">> = {}): ProviderAdapter {
  return { id: adapterId, version, invoke, ...changes };
}

function fixture(invoke: ProviderAdapter["invoke"], limits: Partial<ProviderIngressConfig> = {}) {
  return createProviderIngress(config(limits), [adapter(invoke)]);
}

const identity = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });

function detachedView() {
  const view = new Uint8Array(1);
  structuredClone(view.buffer, { transfer: [view.buffer] });
  return view;
}

function resultIs(result: ProviderIngressResult, outcome: ProviderOutcome, attempted: boolean) {
  assert.ok(validateReceipt(result.receipt), JSON.stringify(validateReceipt.errors));
  assert.deepEqual(result.receipt.outcome, outcome);
  assert.equal(result.receipt.attempted, attempted);
  if (outcome.status !== "succeeded") {
    assert.equal(result.output, undefined);
    assert.equal(result.receipt.output, undefined);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((answer, decline) => { resolve = answer; reject = decline; });
  return { promise, resolve, reject };
}

test("trusted configuration chooses one exact adapter and rejects invalid or ambiguous registration", async () => {
  let unselectedCalls = 0, chosenCalls = 0;
  const unselected = adapter(() => { unselectedCalls++; return response; });
  const chosen = adapter(() => { chosenCalls++; return response; }, { version: "2.0.0" });
  const supplied = config({ adapterVersion: "2.0.0", maxCalls: 1 });
  const ingress = createProviderIngress(supplied, [unselected, chosen]);
  supplied.adapterVersion = "9.0.0";
  supplied.maxCalls = 2;
  chosen.id = "provider.mutated";
  chosen.version = "9.0.0";
  chosen.invoke = () => assert.fail("A later registry mutation changed the selected adapter");
  const first = await ingress.invoke(request);
  resultIs(first, { status: "succeeded" }, true);
  assert.deepEqual(first.receipt.adapter, { id: adapterId, version: "2.0.0" });
  const limited = await ingress.invoke(request);
  resultIs(limited, { status: "rejected", code: "PROVIDER_CALL_LIMIT" }, false);
  assert.equal(chosenCalls, 1);
  assert.equal(unselectedCalls, 0);

  const good = adapter(() => response);
  const hidden = "credential-not-for-diagnostics";
  const withExtra = { ...config(), endpoint: hidden };
  let accessed = false;
  const withAccessor = Object.defineProperty(config(), "adapterId", { enumerable: true,
    get: () => { accessed = true; throw new Error(hidden); } });
  const invalid: Array<[ProviderIngressConfig, ProviderAdapter[]]> = [
    [withExtra, [good]],
    [withAccessor, [good]],
    [config({ adapterId: hidden + " " }), [good]],
    [config({ adapterVersion: "1.0.0\n" }), [good]],
    [config({ adapterVersion: "3.0.0" }), [good]],
    [config({ timeoutMs: 0 }), [good]],
    [config({ timeoutMs: 2_147_483_648 }), [good]],
    [config({ maxCalls: Number.POSITIVE_INFINITY }), [good]],
    [config({ maxConcurrentCalls: 0 }), [good]],
    [config({ maxRequestBytes: -1 }), [good]],
    [config({ maxResponseBytes: 1.5 }), [good]],
    [config(), []],
    [config(), [good, adapter(() => response)]],
  ];
  for (const [candidate, registry] of invalid) {
    assert.throws(() => createProviderIngress(candidate, registry), (error: unknown) => {
      return error instanceof Error && "code" in error && error.code === "PROVIDER_CONFIG_INVALID" && !error.message.includes(hidden);
    });
  }
  assert.equal(accessed, false);
});

test("ingress fingerprints only the byte views and detaches caller, adapter and result buffers", async () => {
  const callerBacking = Buffer.concat([Buffer.from([41]), request, Buffer.from([42])]);
  const caller = callerBacking.subarray(1, -1);
  const replyBacking = Buffer.concat([Buffer.from([43]), response, Buffer.from([44])]);
  const reply = replyBacking.subarray(1, -1);
  const entered = deferred<void>(), release = deferred<void>();
  let suppliedToAdapter: Uint8Array | undefined;
  const ingress = fixture(async (bytes, signal) => {
    suppliedToAdapter = bytes;
    assert.equal(signal.aborted, false);
    entered.resolve();
    await release.promise;
    assert.deepEqual(Buffer.from(bytes), request);
    bytes.fill(8);
    return reply;
  });
  const pending = ingress.invoke(caller);
  caller.fill(7);
  await entered.promise;
  assert.notEqual(suppliedToAdapter?.buffer, caller.buffer);
  release.resolve();
  const result = await pending;
  resultIs(result, { status: "succeeded" }, true);
  assert.deepEqual(result.receipt.request, identity(request));
  assert.deepEqual(result.receipt.output, identity(response));
  assert.deepEqual(Object.keys(result.receipt).sort(), ["adapter", "attempted", "invocationId", "outcome", "output", "request", "schemaVersion"]);
  assert.ok(caller.every(byte => byte === 7));
  assert.ok(result.output instanceof Uint8Array);
  assert.notEqual(result.output.buffer, reply.buffer);
  reply.fill(9);
  assert.deepEqual(Buffer.from(result.output), response);
  assert.equal(JSON.stringify(result.receipt).includes(request.toString()), false);
  assert.equal(JSON.stringify(result.receipt).includes(response.toString()), false);
});

test("request and response limits count exact UTF-8 bytes and invalid inputs do not consume an attempt", async () => {
  let calls = 0, accessed = false;
  const oversized = Object.defineProperty(Buffer.from("缓存!"), "byteLength", {
    get: () => { accessed = true; return 1; },
  });
  const ingress = fixture(() => { calls++; return calls === 1 ? request : oversized; },
    { maxRequestBytes: request.byteLength, maxResponseBytes: request.byteLength, maxCalls: 2 });
  assert.equal(request.byteLength, 6);
  const bad = await ingress.invoke("缓存" as unknown as Uint8Array);
  resultIs(bad, { status: "rejected", code: "PROVIDER_REQUEST_INVALID" }, false);
  assert.equal(bad.receipt.request, undefined);
  const detached = await ingress.invoke(detachedView());
  resultIs(detached, { status: "rejected", code: "PROVIDER_REQUEST_INVALID" }, false);
  assert.equal(detached.receipt.request, undefined);
  const disguised = Object.setPrototypeOf(new Uint16Array([65]), Uint8Array.prototype) as unknown as Uint8Array;
  resultIs(await ingress.invoke(disguised), { status: "rejected", code: "PROVIDER_REQUEST_INVALID" }, false);
  const large = await ingress.invoke(oversized);
  resultIs(large, { status: "rejected", code: "PROVIDER_REQUEST_LIMIT" }, false);
  assert.equal(large.receipt.request, undefined);
  assert.equal(calls, 0);
  const exact = await ingress.invoke(request);
  resultIs(exact, { status: "succeeded" }, true);
  assert.deepEqual(exact.receipt.request, identity(request));
  assert.deepEqual(exact.receipt.output, identity(request));
  const failed = await ingress.invoke(request);
  resultIs(failed, { status: "failed", code: "PROVIDER_RESPONSE_LIMIT" }, true);
  const exhausted = await ingress.invoke(request);
  resultIs(exhausted, { status: "rejected", code: "PROVIDER_CALL_LIMIT" }, false);
  assert.deepEqual(exhausted.receipt.request, identity(request));
  assert.equal(new Set([bad, detached, large, exact, failed, exhausted].map(value => value.receipt.invocationId)).size, 6);
  assert.equal(accessed, false);
  assert.equal(calls, 2);
});

test("adapter rejection, throw and wrong response type each consume one call without retry or leaked metadata", async () => {
  const secret = "private-header-and-adapter-error-body";
  let invokes = 0;
  const ingress = fixture(() => {
    const error = Object.assign(new Error(secret, { cause: { header: secret } }), { code: secret, headers: { authorization: secret } });
    switch (++invokes) {
      case 1: throw error;
      case 2: return Promise.reject(error);
      case 3: return { payload: secret } as unknown as Uint8Array;
      case 4: return detachedView();
      default: return assert.fail("A failed call must not be retried");
    }
  }, { maxCalls: 4 });
  for (const code of ["PROVIDER_FAILURE", "PROVIDER_FAILURE", "PROVIDER_RESPONSE_INVALID", "PROVIDER_RESPONSE_INVALID"] as const) {
    const result = await ingress.invoke(Buffer.from(secret));
    resultIs(result, { status: "failed", code }, true);
    assert.deepEqual(result.receipt.request, identity(Buffer.from(secret)));
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  resultIs(await ingress.invoke(request), { status: "rejected", code: "PROVIDER_CALL_LIMIT" }, false);
  assert.equal(invokes, 4);
});

test("cancellation before admission emits no payload identity and consumes no call", async () => {
  let calls = 0;
  const ingress = fixture(() => { calls++; return response; }, { maxCalls: 1 });
  const secret = "private-local-abort-reason";
  const controller = new AbortController();
  controller.abort(new Error(secret));
  const stopped = await ingress.invoke(request, { signal: controller.signal });
  resultIs(stopped, { status: "cancelled", code: "PROVIDER_CANCELLED" }, false);
  assert.equal(stopped.receipt.request, undefined);
  assert.equal(JSON.stringify(stopped).includes(secret), false);
  assert.equal(calls, 0);
  resultIs(await ingress.invoke(request), { status: "succeeded" }, true);
  assert.equal(calls, 1);
});

test("deadline discards a late success but the unfinished adapter still holds its concurrent slot", { timeout: 5_000 }, async () => {
  let calls = 0;
  const entered = deferred<AbortSignal>(), late = deferred<Uint8Array>();
  const ingress = fixture((_bytes, signal) => {
    if (++calls !== 1) return response;
    entered.resolve(signal);
    return late.promise;
  }, { timeoutMs: 250, maxCalls: 2 });
  const pending = ingress.invoke(request);
  const signal = await entered.promise;
  const expired = await pending;
  resultIs(expired, { status: "timed-out", code: "PROVIDER_DEADLINE" }, true);
  assert.equal(signal.aborted, true);
  const unchanged = JSON.stringify(expired);
  const busy = await ingress.invoke(request);
  resultIs(busy, { status: "rejected", code: "PROVIDER_BUSY" }, false);
  assert.deepEqual(busy.receipt.request, identity(request));
  assert.equal(calls, 1);
  late.resolve(response);
  await setImmediate();
  assert.equal(JSON.stringify(expired), unchanged);
  resultIs(await ingress.invoke(request), { status: "succeeded" }, true);
  resultIs(await ingress.invoke(request), { status: "rejected", code: "PROVIDER_CALL_LIMIT" }, false);
  assert.equal(calls, 2);
});

test("cancellation observes a late rejection without publishing it, freeing capacity only at settlement", { timeout: 5_000 }, async () => {
  let calls = 0;
  const entered = deferred<AbortSignal>(), late = deferred<Uint8Array>();
  const ingress = fixture((_bytes, signal) => {
    if (++calls !== 1) return response;
    entered.resolve(signal);
    return late.promise;
  }, { maxCalls: 2 });
  const secret = "late-provider-error-that-must-not-escape";
  const controller = new AbortController();
  const pending = ingress.invoke(request, { signal: controller.signal });
  const signal = await entered.promise;
  controller.abort(secret);
  const cancelled = await pending;
  resultIs(cancelled, { status: "cancelled", code: "PROVIDER_CANCELLED" }, true);
  assert.ok(signal.aborted);
  assert.deepEqual(cancelled.receipt.request, identity(request));
  assert.equal(JSON.stringify(cancelled).includes(secret), false);
  resultIs(await ingress.invoke(request), { status: "rejected", code: "PROVIDER_BUSY" }, false);
  late.reject(new Error(secret));
  await setImmediate();
  resultIs(cancelled, { status: "cancelled", code: "PROVIDER_CANCELLED" }, true);
  resultIs(await ingress.invoke(request), { status: "succeeded" }, true);
  assert.equal(calls, 2);
});

test("monotonic deadline is checked when a synchronous adapter blocks its timer", { timeout: 5_000 }, async () => {
  let invoked = false;
  const ingress = fixture((_bytes, signal) => {
    invoked = true;
    const end = performance.now() + 110;
    while (performance.now() < end) { /* The timer cannot fire until this synchronous work yields. */ }
    assert.equal(signal.aborted, false);
    return response;
  }, { timeoutMs: 100 });
  const result = await ingress.invoke(request);
  assert.ok(invoked);
  resultIs(result, { status: "timed-out", code: "PROVIDER_DEADLINE" }, true);
});

test("simultaneous submission reserves bounded capacity before adapter dispatch", { timeout: 5_000 }, async () => {
  const entered = deferred<void>(), release = deferred<Uint8Array>();
  let calls = 0;
  const ingress = fixture(() => { if (++calls === 2) entered.resolve(); return release.promise; },
    { maxConcurrentCalls: 2, maxCalls: 3 });
  const first = ingress.invoke(request), second = ingress.invoke(request), third = ingress.invoke(request);
  await entered.promise;
  resultIs(await third, { status: "rejected", code: "PROVIDER_BUSY" }, false);
  assert.equal(calls, 2);
  release.resolve(response);
  for (const result of await Promise.all([first, second])) resultIs(result, { status: "succeeded" }, true);
  resultIs(await ingress.invoke(request), { status: "succeeded" }, true);
  resultIs(await ingress.invoke(request), { status: "rejected", code: "PROVIDER_CALL_LIMIT" }, false);
  assert.equal(calls, 3);
});
