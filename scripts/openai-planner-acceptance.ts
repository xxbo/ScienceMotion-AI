import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolExecutionRecord, ToolSearchQuery } from "../src/contracts/agent-tool";
import type { CreativeHost, CreativeSession } from "../src/contracts/creative-host";
import type { CreativePlannerObservation } from "../src/contracts/creative-planner";
import type { ProjectDocument } from "../src/contracts/project";
import type { ProviderIngressReceipt, ProviderOutcome } from "../src/contracts/provider-ingress";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { openCreativeHost } from "../src/platform/creative-host";
import { planCreativeStep } from "../src/platform/creative-planner";
import type { ProjectSnapshot } from "../src/platform/project-snapshots";

const destination = resolve("out/openai-planner-evidence");
const projectId = "p33a-offline-host", snapshotId = "original-approved-fixture";
const model = "gpt-4o-mini", endpoint = "https://api.openai.com/v1/responses";
const adapter = { id: "openai.responses", version: "1.0.0" };
const limits = { timeoutMs: 3000, maxRequestBytes: 16_384, maxResponseBytes: 2048, maxCalls: 1, maxConcurrentCalls: 1,
  maxWireBytes: 16_384, maxOutputTokens: 128 };
const marker = {
  credential: "sk-offline-acceptance-fake-key-canary",
  brief: "OFFLINE_APPROVED_BRIEF_CANARY",
  output: "OFFLINE_PRIVATE_OBSERVATION_OUTPUT_CANARY",
  diagnosticCode: "OFFLINE_PRIVATE_DIAGNOSTIC_CODE_CANARY",
  diagnosticText: "OFFLINE_PRIVATE_DIAGNOSTIC_MESSAGE_CANARY",
  diagnosticDetail: "OFFLINE_PRIVATE_DIAGNOSTIC_DETAIL_CANARY",
  priorInput: "OFFLINE_PRIVATE_PRIOR_INPUT_CANARY",
  priorCallId: "OFFLINE_PRIVATE_PRIOR_CALL_CANARY",
  priorArtifact: "OFFLINE_PRIVATE_ARTIFACT_URI_CANARY",
  providerText: "OFFLINE_PRIVATE_PROVIDER_TEXT_CANARY",
  proposalBody: "OFFLINE_MODEL_PROPOSAL_VALUE_CANARY",
};
const brief = "Design a second simple cache teaching scene. " + marker.brief;
const observation: CreativePlannerObservation = {
  callId: marker.priorCallId,
  decision: { kind: "invoke", toolId: "project.inspect", toolVersion: "1.0.0", input: { raw: marker.priorInput } },
  result: { ok: false, output: { raw: marker.output }, diagnostics: [{ level: "error", code: marker.diagnosticCode,
    message: marker.diagnosticText, details: { raw: marker.diagnosticDetail } }],
    artifacts: [{ id: "offline-artifact-placeholder", mediaType: "text/plain", uri: marker.priorArtifact }] },
};
const omittedFromRequest = [marker.credential, marker.output, marker.diagnosticCode, marker.diagnosticText,
  marker.diagnosticDetail, marker.priorInput, marker.priorCallId, marker.priorArtifact];
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const fingerprint = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const textFingerprint = (value: string) => fingerprint(Buffer.from(value));

await mkdir(destination, { recursive: true });
await rm(join(destination, "evidence.json"), { force: true });
const directory = await mkdtemp(join(tmpdir(), "sciencemotion-openai-planner-"));
const originalFetch = globalThis.fetch;
let phase = "setup", globalFetchAttempts = 0, rendererCalls = 0, harnessCalls = 0, host: CreativeHost | undefined;
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };
const renderer = {
  id: "offline.no-render", version: "1.0.0",
  async renderPreview(): Promise<never> { rendererCalls++; throw new Error("Offline planner must not render"); },
  async renderVideo(): Promise<never> { rendererCalls++; throw new Error("Offline planner must not render"); },
};
async function harnessInvoke<T>(session: CreativeSession, toolId: string, input: unknown, runId: string) {
  const tool = await session.manifest(toolId);
  assert.ok(tool);
  const result = await session.invoke({ toolId, toolVersion: tool.version, input, runId, callId: String(++harnessCalls) });
  assert.equal(result.ok, true, "Offline harness Host call failed");
  return result.output as T;
}
async function tree(prefix: string): Promise<{ path: string; sha256: string; byteLength: number }[]> {
  try {
    const entries = await readdir(join(directory, prefix), { withFileTypes: true });
    const children = await Promise.all(entries.filter(item => !item.name.endsWith(".lock")).map(async item => {
      const path = prefix + "/" + item.name;
      if (item.isDirectory()) return tree(path);
      assert.ok(item.isFile());
      return [{ path, ...fingerprint(await readFile(join(directory, path))) }];
    }));
    return children.flat().sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}
const protectedDisk = async () => (await Promise.all(["projects", "executions", "artifacts", "references", "jobs"].map(tree))).flat();
const ledger = async () => JSON.parse(await readFile(join(directory, "executions", "executions.json"), "utf8")) as {
  records: ToolExecutionRecord[];
};

try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[a-f0-9]{40}$/);
  globalThis.fetch = async () => { globalFetchAttempts++; throw new Error("Unexpected global fetch"); };
  const { createOpenAIPlanner } = await import("../src/platform/openai-planner");

  phase = "baseline-host-and-discovery";
  host = await openCreativeHost({ directory, renderer });
  const setup = host.createSession({ projectId, permissions: ["project.read", "project.write", "snapshot.write", "snapshot.read"],
    toolIds: ["project.create", "project.inspect", "project.scene.create", "project.snapshot.save", "project.snapshot.inspect"] });
  await harnessInvoke(setup, "project.create", { name: "Offline planner acceptance", episodeId: "p33a-fixture", durationFrames: 48 }, "fixture-setup");
  await harnessInvoke(setup, "project.scene.create", { sceneId: "original-scene", name: "Existing scene", startFrame: 0, durationFrames: 24 }, "fixture-setup");
  const original = await harnessInvoke<ProjectDocument>(setup, "project.inspect", {}, "fixture-setup");
  await harnessInvoke(setup, "project.snapshot.save", { snapshotId, revisionId: original.revisions.at(-1)!.id }, "fixture-setup");
  const snapshot = await harnessInvoke<ProjectSnapshot>(setup, "project.snapshot.inspect", { snapshotId }, "fixture-setup");
  assert.deepEqual(snapshot.document, original);
  const session = host.createSession({ projectId, permissions: ["project.read", "project.write"],
    toolIds: ["project.inspect", "project.scene.create", "project.snapshot.restore"] });
  const catalogue = await session.discover({ limit: 16 });
  const expectedIds = ["project.inspect", "project.scene.create"];
  assert.deepEqual(catalogue.tools.map(row => row.id).sort(), expectedIds);
  const sceneQuery: ToolSearchQuery = { limit: 1, offset: catalogue.tools.findIndex(row => row.id === "project.scene.create") };
  const page = await session.discover(sceneQuery);
  assert.deepEqual(page.tools.map(row => row.id), ["project.scene.create"]);
  const version = page.tools[0].version;
  assert.equal((await session.manifest("project.inspect"))?.id, "project.inspect");
  assert.equal((await session.manifest("project.scene.create"))?.version, version);
  assert.equal(await session.manifest("project.snapshot.restore"), undefined);
  const jobsBefore = await session.jobs.list();
  assert.equal(jobsBefore.total, 0);
  const artifacts = new FileSystemArtifactStore(join(directory, "artifacts"));
  assert.deepEqual(await artifacts.list(), []);
  const originalLedger = await ledger();
  assert.equal(originalLedger.records.length, harnessCalls);
  assert.ok(originalLedger.records.every(row => row.runId === "fixture-setup" && row.status === "succeeded"));
  const originalDisk = await protectedDisk();
  assert.ok(originalDisk.some(row => row.path.startsWith("projects/")) && originalDisk.some(row => row.path === "executions/executions.json"));

  const proposed = { kind: "invoke", toolId: "project.scene.create", toolVersion: version,
    input: { sceneId: "would-add-scene", name: marker.proposalBody, startFrame: 24, durationFrames: 24 } };
  const responseMessage = (text: string) => ({ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
  const completion = (text: string) => ({ object: "response", status: "completed", model, output: [responseMessage(text)] });
  const body = (response: unknown, status = 200) => new Response(JSON.stringify(response), { status, headers: { "Content-Type": "application/json" } });
  type ReceiptView = { attempted: boolean; outcome: ProviderOutcome; request?: ProviderIngressReceipt["request"]; output?: ProviderIngressReceipt["output"] };
  type WireCall = { request: ReturnType<typeof fingerprint>; method: string; url: string };
  type Scenario = { scenario: string; httpRequests: number; code?: string; receipt: ReceiptView };
  const scenarios: Scenario[] = [];
  const expectedContext = {
    projectId, brief,
    catalogue: { tools: page.tools.map(({ id, version, description, inputSchema }) => ({ id, version, description, inputSchema })) },
    observation: { toolId: observation.decision.toolId, toolVersion: observation.decision.toolVersion, ok: observation.result.ok },
  };

  const invocationIds = new Set<string>(), allWireCalls: WireCall[] = [];
  type Outcome = { code?: string; decision?: unknown; provider: ProviderOutcome; text?: string; httpRequests?: 0 | 1 };
  const succeeded = { status: "succeeded" } as const;
  const failed = { status: "failed", code: "PROVIDER_FAILURE" } as const;
  async function run(scenario: string, respond: (request: Request) => Response | Promise<Response>, expected: Outcome,
    options: { limits?: Partial<typeof limits>; signal?: AbortSignal } = {}) {
    const receipts: ProviderIngressReceipt[] = [], wire: WireCall[] = [];
    const configuredLimits = { ...limits, ...options.limits };
    const planner = createOpenAIPlanner({ model, limits: configuredLimits }, {
      apiKey: marker.credential,
      onReceipt(receipt) { receipts.push(receipt); },
      async fetcher(input, init) {
        const request = new Request(input, init);
        assert.deepEqual([request.method, request.url, request.redirect, request.credentials],
          ["POST", endpoint, "error", "omit"]);
        assert.equal(request.headers.get("Authorization"), "Bearer " + marker.credential);
        assert.equal(request.headers.get("Content-Type"), "application/json");
        for (const [name, value] of request.headers) {
          if (name.toLowerCase() !== "authorization") assert.equal(value.includes(marker.credential), false);
        }
        const bytes = new Uint8Array(await request.arrayBuffer());
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        for (const privateValue of omittedFromRequest) assert.equal(text.includes(privateValue), false);
        const { input: context, instructions, ...envelope } = JSON.parse(text);
        assert.equal(typeof instructions, "string");
        assert.ok(instructions.trim().length > 0);
        assert.equal(typeof context, "string");
        assert.deepEqual(JSON.parse(context), expectedContext);
        assert.deepEqual(envelope, { model, store: false, stream: false, max_output_tokens: configuredLimits.maxOutputTokens,
          tools: [], tool_choice: "none", text: { format: { type: "json_object" } } });
        const recorded = { request: fingerprint(bytes), method: request.method, url: request.url };
        wire.push(recorded);
        allWireCalls.push(recorded);
        return respond(request);
      },
    });
    const proposal = planCreativeStep(session, planner, { brief, query: sceneQuery, observation, signal: options.signal });
    if (expected.code) {
      await assert.rejects(proposal, error => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, expected.code);
        for (const secret of Object.values(marker)) assert.equal(error.message.includes(secret), false);
        return true;
      });
    } else assert.deepEqual(await proposal, expected.decision);
    const requests = expected.httpRequests ?? 1;
    assert.equal(wire.length, requests, "Expected the exact number of validated mock transport calls");
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert.match(receipt.invocationId, /^[a-f0-9-]{36}$/);
    assert.equal(invocationIds.has(receipt.invocationId), false);
    invocationIds.add(receipt.invocationId);
    assert.deepEqual(receipt.adapter, adapter);
    assert.equal(receipt.attempted, requests === 1);
    assert.deepEqual(receipt.outcome, expected.provider);
    if (requests) assert.deepEqual(receipt.request, wire[0].request);
    else assert.equal(Object.hasOwn(receipt, "request"), false);
    if (expected.text !== undefined) assert.deepEqual(receipt.output, textFingerprint(expected.text));
    else assert.equal(Object.hasOwn(receipt, "output"), false);
    for (const secret of Object.values(marker)) assert.equal(serialize(receipt).includes(secret), false);
    scenarios.push({ scenario, httpRequests: requests, ...(expected.code && { code: expected.code }),
      receipt: { attempted: receipt.attempted, outcome: receipt.outcome,
        ...(receipt.request && { request: receipt.request }), ...(receipt.output && { output: receipt.output }) } });
    assert.deepEqual(await protectedDisk(), originalDisk, "Planning must not write Host project, execution, artifact or job state");
    assert.equal(rendererCalls, 0);
  }
  async function decision(scenario: string, value: unknown, code?: string) {
    const text = JSON.stringify(value);
    await run(scenario, () => body(completion(text)), { code, decision: value, provider: succeeded, text });
  }

  phase = "local-proposal-validation";
  await decision("allowed-proposal-not-executed", proposed);
  await decision("manifest-visible-but-off-page", { kind: "invoke", toolId: "project.inspect", toolVersion: "1.0.0", input: {} },
    "PLANNER_TOOL_NOT_DISCOVERED");
  await decision("permission-denied", { kind: "invoke", toolId: "project.snapshot.restore", toolVersion: "1.0.0",
    input: { snapshotId } }, "PLANNER_TOOL_NOT_DISCOVERED");
  await decision("wrong-tool-version", { ...proposed, toolVersion: "2.0.0" }, "PLANNER_TOOL_VERSION_MISMATCH");
  await decision("invalid-tool-input", { ...proposed, input: { ...proposed.input, durationFrames: 0 } }, "PLANNER_TOOL_INPUT_INVALID");
  await decision("model-asserts-execution-authority", { ...proposed, runId: marker.proposalBody }, "PLANNER_DECISION_INVALID");

  phase = "provider-envelope-and-bounds";
  const providerFailure = { code: "PROVIDER_FAILURE", provider: failed };
  const proposalText = JSON.stringify(proposed);
  await run("provider-refusal", () => body({ ...completion(proposalText),
    output: [{ ...responseMessage(proposalText), content: [{ type: "refusal", refusal: marker.providerText }] }] }), providerFailure);
  await run("provider-incomplete", () => body({ ...completion(proposalText), status: "incomplete",
    incomplete_details: { reason: marker.providerText } }), providerFailure);
  await run("provider-native-tool-call", () => body({ ...completion(proposalText),
    output: [responseMessage(proposalText), { type: "function_call", name: "project.scene.create", arguments: proposalText }] }), providerFailure);
  await run("provider-http-429", () => body({ error: { message: marker.providerText } }, 429), providerFailure);
  let streamCancelled = 0;
  await run("streamed-body-limit", () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(limits.maxWireBytes + 1)); },
    cancel() { streamCancelled++; },
  })), providerFailure);
  assert.equal(streamCancelled, 1);
  const oversizedSummary = marker.providerText.repeat(Math.ceil((limits.maxResponseBytes + 1) / marker.providerText.length));
  await run("accepted-text-byte-limit", () => body(completion(JSON.stringify({
    kind: "finish", summary: oversizedSummary,
  }))), {
    code: "PROVIDER_RESPONSE_LIMIT", provider: { status: "failed", code: "PROVIDER_RESPONSE_LIMIT" },
  });
  await run("request-byte-limit-before-transport", () => { throw new Error("Request ceiling was bypassed"); }, {
    code: "PROVIDER_REQUEST_LIMIT", provider: { status: "rejected", code: "PROVIDER_REQUEST_LIMIT" }, httpRequests: 0,
  }, { limits: { maxRequestBytes: 64 } });

  phase = "active-cancellation";
  const cancellation = new AbortController();
  let markStarted!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>(resolve => { markStarted = resolve; });
  const stopped = run("active-cancellation", request => new Promise<Response>((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(new Error(marker.providerText)), { once: true });
    markStarted(request.signal);
  }), { code: "PROVIDER_CANCELLED", provider: { status: "cancelled", code: "PROVIDER_CANCELLED" } }, { signal: cancellation.signal });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const signal = await Promise.race([entered, stopped.then(() => {
      throw new Error("Offline cancellation finished before the transport entered");
    }), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Offline transport entry wait exceeded")), 5000);
    })]);
    assert.equal(signal.aborted, false);
    cancellation.abort(new Error(marker.providerText));
    await stopped;
    assert.equal(signal.aborted, true);
  } finally {
    clearTimeout(timer);
    cancellation.abort();
  }

  phase = "prove-no-effects";
  assert.deepEqual(await protectedDisk(), originalDisk);
  assert.deepEqual(await ledger(), originalLedger);
  assert.deepEqual(await artifacts.list(), []);
  assert.deepEqual(await session.jobs.list(), jobsBefore);
  assert.equal(globalFetchAttempts, 0);
  assert.equal(rendererCalls, 0);
  assert.equal(scenarios.length, 14);
  assert.equal(allWireCalls.length, 13);
  assert.equal(new Set(allWireCalls.map(call => call.request.sha256)).size, 1);
  assert.equal(allWireCalls.every(call => call.url === endpoint && call.method === "POST"), true);
  const setupExecutions = originalLedger.records.length;

  await host.close();
  host = await openCreativeHost({ directory, renderer });
  const observer = host.createSession({ projectId, permissions: ["project.read", "snapshot.read"],
    toolIds: ["project.inspect", "project.snapshot.inspect"] });
  assert.deepEqual(await harnessInvoke<ProjectDocument>(observer, "project.inspect", {}, "fixture-reopen"), original);
  assert.deepEqual(await harnessInvoke<ProjectSnapshot>(observer, "project.snapshot.inspect", { snapshotId }, "fixture-reopen"), snapshot);
  assert.deepEqual((await ledger()).records.slice(setupExecutions).map(row => [row.runId, row.toolId]), [
    ["fixture-reopen", "project.inspect"], ["fixture-reopen", "project.snapshot.inspect"],
  ]);
  assert.equal(rendererCalls, 0);
  assert.equal(globalFetchAttempts, 0);
  await host.close();
  host = undefined;

  phase = "archive-redacted-evidence";
  const archive = {
    schemaVersion: "1.0.0", status: "passed", checkout, mode: "offline-http-double",
    adapter, model, catalogue: { availableToolIds: expectedIds, offeredToolIds: page.tools.map(row => row.id), total: page.total,
      limit: page.limit, offset: page.offset, deniedToolIds: ["project.snapshot.restore"] },
    acceptedProposal: { kind: proposed.kind, toolId: proposed.toolId, toolVersion: proposed.toolVersion, executed: false },
    scenarios,
    transport: { endpoint, method: "POST", httpRequests: allWireCalls.length, globalFetchAttempts, maxOutputTokens: limits.maxOutputTokens,
      requestFingerprint: allWireCalls[0].request, providerToolsDisabled: true, redirectMode: "error",
      credentialOnlyInAuthorization: true, privateObservationFieldsOmitted: true, oversizedStreamCancelled: true },
    host: { projectId, snapshotId, setupExecutions, proposalExecutions: 0, rendererCalls, artifacts: 0, renderJobs: 0,
      diskUnchangedDuringPlanning: true, originalProjectAndSnapshotIntactAfterReopen: true },
  };
  for (const secret of Object.values(marker)) assert.equal(serialize(archive).includes(secret), false);
  Object.assign(report, archive);
  console.log("Verified scoped offline OpenAI proposals and bounded failures without executing tools or changing the Host.");
} catch {
  Object.assign(report, { status: "failed", phase });
  throw new Error("Offline OpenAI planner acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  try { await host?.close(); }
  finally {
    try { await writeFile(join(destination, "evidence.json"), serialize(report)); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}
