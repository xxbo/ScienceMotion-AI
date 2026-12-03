import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { AgentToolManifest } from "../contracts/agent-tool";
import type { CreativePlannerContext } from "../contracts/creative-planner";
import type { OpenAIPlannerConfig, OpenAIPlannerOptions } from "../contracts/openai-planner";
import type { ProviderIngressReceipt, ProviderOutcome } from "../contracts/provider-ingress";
import { CreativePlanningError, planCreativeStep } from "./creative-planner";
import { createOpenAIPlanner } from "./openai-planner";

const endpoint = "https://api.openai.com/v1/responses";
const model = "gpt-4.1-mini-2025-04-14";
const key = "offline-fixture-key-no-network";
const brief = "用已批准的材料解释缓存命中。";
const privateMaterial = "private-tool-envelope";
const finish = { kind: "finish", summary: "保留已批准的镜头。" };
const allowed = { kind: "invoke", toolId: "project.inspect", toolVersion: "1.0.0", input: { select: "title" } };

function config(limits: Partial<OpenAIPlannerConfig["limits"]> = {}): OpenAIPlannerConfig {
  return { model, limits: { timeoutMs: 2_000, maxRequestBytes: 65_536, maxResponseBytes: 2_048, maxCalls: 20,
    maxConcurrentCalls: 1, maxWireBytes: 16_384, maxOutputTokens: 512, ...limits } };
}
function tool(): AgentToolManifest {
  return {
    id: allowed.toolId, version: allowed.toolVersion, namespace: "project", name: "Inspect", category: "editing",
    description: "Read one allowed projection of the current project.",
    inputSchema: { type: "object", additionalProperties: false, required: ["select"],
      properties: { select: { type: "string", enum: ["title"] } } },
    outputSchema: { description: privateMaterial + "-output-schema" },
    execution: { deterministic: true, stateful: false, destructive: false, cost: "low", permissions: [privateMaterial + "-permission"] },
    examples: [{ input: privateMaterial + "-example" }], pluginId: privateMaterial + "-plugin", capabilities: [privateMaterial + "-capability"],
  };
}
function context(): CreativePlannerContext {
  return {
    protocolVersion: "1.0.0", projectId: "local-project", brief, catalogue: { tools: [tool()], total: 3, limit: 1, offset: 1 },
    observation: {
      callId: privateMaterial + "-call", decision: { ...allowed, kind: "invoke", input: privateMaterial + "-prior-input" },
      result: { ok: false, output: privateMaterial + "-prior-output", diagnostics: [
        { level: "error", code: "EXAMPLE_FAILURE", message: privateMaterial + "-diagnostic" },
      ], artifacts: [{ id: privateMaterial + "-artifact", mediaType: "text/plain", uri: "file:///private/workspace" }] },
    },
  };
}
function envelope(text = JSON.stringify(finish)) {
  return { object: "response", model, status: "completed", output: [
    { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] },
  ] };
}
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const fake = (decision: unknown = finish): typeof fetch => async () => json(envelope(JSON.stringify(decision)));
const none: typeof fetch = async () => assert.fail("The offline fixture must not dispatch");
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = none; });
test.after(() => { globalThis.fetch = realFetch; });
function planner(fetcher: typeof fetch, limits: Partial<OpenAIPlannerConfig["limits"]> = {}, onReceipt?: OpenAIPlannerOptions["onReceipt"]) {
  return createOpenAIPlanner(config(limits), { apiKey: key, fetcher, onReceipt });
}
const identity = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
async function actualBody(init: RequestInit | undefined) {
  return Buffer.from(await new Request(endpoint, { method: "POST", body: init?.body }).arrayBuffer());
}
function providerError(code: Exclude<ProviderOutcome, { status: "succeeded" }>["code"]) {
  return (error: unknown) => {
    assert.ok(error instanceof CreativePlanningError);
    assert.equal(error.code, code);
    assert.ok(!error.message.includes(key) && !error.message.includes(privateMaterial));
    return true;
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

test("a single fixed Responses request sends only scoped context, no authority or raw observations", async () => {
  const supplied = context(), source = supplied.catalogue.tools[0], receipts: ProviderIngressReceipt[] = [];
  let sent: Buffer | undefined, init: RequestInit | undefined, calls = 0;
  const adapter = planner(async (url, options) => {
    calls++;
    assert.equal(String(url), endpoint);
    init = options;
    sent = await actualBody(init);
    return json(envelope(JSON.stringify(allowed)));
  }, {}, receipt => { receipts.push(receipt); });
  const response = await adapter.propose(supplied);
  assert.equal(response, JSON.stringify(allowed));
  assert.equal(calls, 1);
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.credentials, "omit");
  assert.ok(init?.signal instanceof AbortSignal);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("authorization"), `Bearer ${key}`);
  assert.equal(headers.has("cookie"), false);
  assert.equal(headers.get("content-type"), "application/json");
  assert.ok(sent);
  const body = sent.toString("utf8");
  const { instructions, input, ...policy } = JSON.parse(body);
  assert.equal(typeof instructions, "string");
  assert.ok(instructions.trim());
  assert.deepEqual(policy, { model, store: false, stream: false, max_output_tokens: 512,
    tools: [], tool_choice: "none", text: { format: { type: "json_object" } } });
  assert.deepEqual(JSON.parse(input), {
    projectId: supplied.projectId, brief,
    catalogue: { tools: [
      { id: source.id, version: source.version, description: source.description, inputSchema: source.inputSchema },
    ] },
    observation: { toolId: allowed.toolId, toolVersion: allowed.toolVersion, ok: false },
  });
  assert.ok(!body.includes(key) && !body.includes(privateMaterial) && !body.includes("file:///private/workspace"));
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].request, identity(sent));
  assert.deepEqual(receipts[0].output, identity(Buffer.from(response)));
  assert.deepEqual(receipts[0].outcome, { status: "succeeded" });
  assert.ok(!JSON.stringify(receipts[0]).includes(key) && !JSON.stringify(receipts[0]).includes(brief));
});

test("the provider cannot bypass P1.4 discovery, version or schema checks and nothing invokes a tool", async () => {
  const allowedTool = tool();
  let executions = 0;
  const session = {
    projectId: "local-project",
    discover: async () => ({ tools: [allowedTool], total: 1, limit: 1, offset: 0 }),
    manifest: async (id: string) => id === allowedTool.id ? allowedTool : undefined,
    invoke: async () => { executions++; return assert.fail("A plan must not invoke a tool"); },
  };
  assert.deepEqual(await planCreativeStep(session, planner(fake(allowed)), { brief }), allowed);
  for (const [decision, code] of [
    [{ ...allowed, toolId: "secret.write" }, "PLANNER_TOOL_NOT_DISCOVERED"],
    [{ ...allowed, toolVersion: "2.0.0" }, "PLANNER_TOOL_VERSION_MISMATCH"],
    [{ ...allowed, input: { select: "all" } }, "PLANNER_TOOL_INPUT_INVALID"],
    [{ ...allowed, authorization: "grant-all" }, "PLANNER_DECISION_INVALID"],
  ] as const) await assert.rejects(() => planCreativeStep(session, planner(fake(decision)), { brief }), { code });
  assert.equal(executions, 0);
});

test("invalid configuration and a malformed proposal context do not dispatch", async () => {
  for (const [candidate, apiKey] of [
    [config(), ""], [config(), "bad\r\nkey"], [config(), "白"],
    [{ ...config(), model: "https://example.invalid/unknown" }, key],
    [config({ maxOutputTokens: 15 }), key], [config({ maxWireBytes: 0 }), key],
  ] as const) assert.throws(() => createOpenAIPlanner(candidate, { apiKey, fetcher: none }), {
    code: "OPENAI_PLANNER_CONFIG_INVALID",
  });
  const adapter = planner(none);
  for (const supplied of [{ ...context(), protocolVersion: "9.0.0" }, { ...context(), brief: " \t " }]) {
    await assert.rejects(() => adapter.propose(supplied as CreativePlannerContext), { code: "PLANNER_PROVIDER_CONTEXT_INVALID" });
  }
});

test("tool calls, mixed outputs, refusals, redirects and incomplete or wrong-model responses are rejected", async () => {
  const hidden = "private-provider-exception-and-body";
  const reply = envelope(), message = reply.output[0], extra = { type: "function_call", name: "secret.write", arguments: "{}" };
  const responses = [
    json({ ...reply, output: [extra] }), json({ ...reply, output: [message, extra] }),
    json({ ...reply, model: "unconfigured-model" }), json({ ...reply, status: "incomplete" }),
    json({ ...reply, output: [{ ...message, role: "user" }] }),
    json({ ...reply, output: [{ ...message, status: "incomplete" }] }),
    json({ ...reply, output: [{ ...message, content: [{ type: "refusal", refusal: hidden }] }] }),
    json(envelope("\uD800")),
    Response.redirect("https://example.invalid/untrusted-location"),
    new Response(hidden, { status: 500 }),
  ];
  let calls = 0;
  const receipts: ProviderIngressReceipt[] = [];
  const adapter = planner(async () => responses[calls++] ?? assert.fail("A response failure must not be retried"), {}, receipt => {
    receipts.push(receipt);
  });
  for (const _reply of responses) await assert.rejects(() => adapter.propose(context()), providerError("PROVIDER_FAILURE"));
  assert.equal(calls, responses.length);
  assert.equal(receipts.length, calls);
  for (const receipt of receipts) {
    assert.deepEqual(receipt.outcome, { status: "failed", code: "PROVIDER_FAILURE" });
    assert.equal(receipt.attempted, true);
    assert.equal(receipt.output, undefined);
  }
  assert.ok(!JSON.stringify(receipts).includes(hidden) && !JSON.stringify(receipts).includes(key));
});

test("request limit uses actual UTF-8 HTTP body bytes, distinct from wire and decision output limits", async () => {
  let wireRequest: Buffer | undefined;
  const measurement = planner(async (_url, init) => { wireRequest = await actualBody(init); return json(envelope()); });
  const decision = await measurement.propose(context());
  assert.ok(wireRequest && wireRequest.byteLength > wireRequest.toString("utf8").length);
  const size = wireRequest.byteLength;
  await assert.rejects(() => planner(none, { maxRequestBytes: size - 1 }).propose(context()), providerError("PROVIDER_REQUEST_LIMIT"));
  assert.equal(await planner(fake(), { maxRequestBytes: size }).propose(context()), decision);
  await assert.rejects(() => planner(fake(), { maxResponseBytes: Buffer.byteLength(decision) - 1 }).propose(context()),
    providerError("PROVIDER_RESPONSE_LIMIT"));

  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.alloc(20)); controller.enqueue(Buffer.alloc(20)); },
    cancel() { cancelled = true; },
  });
  const wire = planner(async () => new Response(stream, { headers: { "Content-Length": "20" } }), { maxWireBytes: 32 });
  await assert.rejects(() => wire.propose(context()), providerError("PROVIDER_FAILURE"));
  assert.equal(stream.locked, false);
  assert.equal(cancelled, true);
});

test("a deadline drops the late decision, but the unsettled transport keeps its concurrent slot", { timeout: 5_000 }, async () => {
  const entered = deferred<AbortSignal>(), late = deferred<Response>();
  const receipts: ProviderIngressReceipt[] = [];
  let calls = 0;
  const adapter = planner(async (_url, init) => {
    if (++calls !== 1) return json(envelope());
    assert.ok(init?.signal instanceof AbortSignal);
    entered.resolve(init.signal);
    return late.promise;
  }, { timeoutMs: 250, maxCalls: 2 }, receipt => { receipts.push(receipt); });
  const pending = adapter.propose(context()), signal = await entered.promise;
  await assert.rejects(pending, providerError("PROVIDER_DEADLINE"));
  assert.equal(signal.aborted, true);
  await assert.rejects(() => adapter.propose(context()), providerError("PROVIDER_BUSY"));
  assert.equal(calls, 1);
  late.resolve(json(envelope(JSON.stringify(allowed))));
  await setImmediate();
  assert.equal(await adapter.propose(context()), JSON.stringify(finish));
  await assert.rejects(() => adapter.propose(context()), providerError("PROVIDER_CALL_LIMIT"));
  assert.equal(calls, 2);
  assert.deepEqual(receipts.map(item => [item.outcome.status, item.attempted]),
    [["timed-out", true], ["rejected", false], ["succeeded", true], ["rejected", false]]);
});

test("cancellation and a throwing observer do not leak secrets or corrupt the provider result", async () => {
  const controller = new AbortController(), inFlight = new AbortController();
  const entered = deferred<AbortSignal>(), late = deferred<Response>();
  const reason = new Error(privateMaterial + "-cancel");
  controller.abort(reason);
  let calls = 0;
  const receipts: ProviderIngressReceipt[] = [];
  const adapter = planner(async (_url, init) => {
    if (++calls !== 1) return json(envelope());
    assert.ok(init?.signal instanceof AbortSignal);
    entered.resolve(init.signal);
    return late.promise;
  }, { maxCalls: 2 }, receipt => {
    receipts.push(structuredClone(receipt));
    receipt.outcome = { status: "failed", code: "PROVIDER_FAILURE" };
    throw new Error(privateMaterial + "-observer");
  });
  await assert.rejects(() => adapter.propose(context(), controller.signal), providerError("PROVIDER_CANCELLED"));
  assert.equal(calls, 0);
  const pending = adapter.propose(context(), inFlight.signal), signal = await entered.promise;
  inFlight.abort(reason);
  await assert.rejects(pending, providerError("PROVIDER_CANCELLED"));
  assert.equal(signal.aborted, true);
  late.resolve(json(envelope(JSON.stringify(allowed))));
  await setImmediate();
  assert.equal(await adapter.propose(context()), JSON.stringify(finish));
  assert.equal(calls, 2);
  assert.deepEqual(receipts.map(item => [item.outcome.status, item.attempted]),
    [["cancelled", false], ["cancelled", true], ["succeeded", true]]);
  assert.ok(!JSON.stringify(receipts).includes(privateMaterial) && !JSON.stringify(receipts).includes(key));
});
