import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ClaimReviewPackage } from "../contracts/claim-review";
import type { EditorialEvidencePackage, EditorialSourceCapture } from "../contracts/editorial-evidence";
import type { EpisodePackage } from "../contracts/episode";
import type { OpenAIPlannerConfig } from "../contracts/openai-planner";
import type { ProviderIngressReceipt } from "../contracts/provider-ingress";
import type { SourceDraftClaim, SourceLinkedDraftProposal } from "../contracts/source-linked-draft";
import { hashClaimReviewBinding } from "./claim-review";
import { hashEditorialEpisode } from "./editorial-evidence";
import { createOpenAISourceDraftGenerator } from "./source-linked-draft";

const endpoint = "https://api.openai.com/v1/responses", model = "gpt-4.1-mini-2025-04-14";
const apiKey = "fixture-no-live-key", time = "2026-12-03T00:00:00.000Z";
const brief = "用批准的样本解释缓存命中。";
const fact = "fact-selected", example = "example-selected", unselected = "fact-unselected";
const quote = "private-source-quote-with-measured-value-11";
const scope = "仅限本次固定请求序列和实验配置。", disclosure = "这是演示假设，不是测量结果。";
const sentinels = ["private-fixture-dataset", "private-fixture-citation", "private-reviewer-identity",
  "private-review-note", "private-episode-narration", "private-episode-identity"];
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const denied: typeof fetch = async () => assert.fail("No live provider dispatch is allowed");
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = denied; });
test.after(() => { globalThis.fetch = realFetch; });

function fixture() {
  const [sourceId, citationId, reviewerId, note, narrationText, episodeId] = sentinels;
  const bytes = Buffer.from(quote + "\n");
  const capture: EditorialSourceCapture = { sourceId, artifactId: `sha256:${sha(bytes)}`, byteLength: bytes.length, mediaType: "text/plain" };
  const episode: EpisodePackage = {
    schemaVersion: "1.0.0",
    episode: { id: episodeId, title: "Draft fixture", language: "zh", audience: "General",
      durationFrames: 24, fps: 24, outputProfile: { width: 640, height: 360 } },
    sources: [{ id: sourceId, title: "Fixture", publisher: "Unit", retrievedAt: time, url: "https://example.invalid/offline" }],
    claims: [
      { id: fact, statement: "已观测样本的平均值为 11 ns。", sourceIds: [sourceId], confidence: "medium",
        caveats: ["同一请求序列", "不做跨设备推论"], value: 11, unit: "ns" },
      { id: example, statement: "假设重复同样的访问。", sourceIds: [], confidence: "illustrative", caveats: ["仅用于演示"] },
      { id: unselected, statement: "另一项已批准但不在本次选择内。", sourceIds: [sourceId], confidence: "medium", caveats: [] },
      { id: "fact-pending", statement: "尚未审核。", sourceIds: [sourceId], confidence: "low", caveats: [] },
      { id: "fact-rejected", statement: "没有获批。", sourceIds: [sourceId], confidence: "low", caveats: [] },
    ],
    narration: [{ id: "old-narration", text: narrationText, claimIds: [fact], timing: { startFrame: 0, endFrame: 24 } }],
    shots: [{ id: "old-shot", sceneType: "placeholder", durationFrames: 24, narrationIds: ["old-narration"],
      sceneIntent: { summary: "Existing shot" }, transition: "cut" }],
    captions: [], assets: [], audioCues: [],
  };
  const binding = { id: episodeId, contentHash: hashEditorialEpisode(episode) };
  const evidence: EditorialEvidencePackage = {
    schemaVersion: "1.0.0", episode: { ...binding }, sources: [capture],
    citations: [{ id: citationId, sourceId, locator: { kind: "utf8-lines", startLine: 1, endLine: 1, quote } }],
    claims: episode.claims.map(({ id }) => id === example
      ? { claimId: id, kind: "illustrative", disclosure, citationIds: [], review: { status: "pending" } }
      : { claimId: id, kind: "factual", citationIds: [citationId], review: { status: "pending" } }),
  };
  const review: ClaimReviewPackage = {
    schemaVersion: "1.0.0", episode: { ...binding },
    claims: episode.claims.map(({ id }) => id === example
      ? { claimId: id, kind: "illustrative", review: { status: "pending" } }
      : { claimId: id, kind: "factual", scope, citations: [{ citationId, relation: "supports" }], review: { status: "pending" } }),
  };
  for (const row of review.claims) {
    if (row.claimId === "fact-pending") continue;
    row.review = { status: row.claimId === "fact-rejected" ? "rejected" : "approved", reviewerId, reviewedAt: time, note,
      bindingHash: hashClaimReviewBinding(episode, evidence, row) };
  }
  return { brief, claimIds: [fact, example], episode, evidence, review, sourceBytes: new Map<string, Uint8Array>([[capture.artifactId, bytes]]) };
}

function expectedClaims(input: ReturnType<typeof fixture>): SourceDraftClaim[] {
  return input.claimIds.map(claimId => {
    const { statement, confidence, caveats, value, unit } = input.episode.claims.find(item => item.id === claimId)!;
    const decision = input.review.claims.find(item => item.claimId === claimId)!.review;
    if (decision.status !== "approved") return assert.fail("Selected fixture claim is not approved");
    const base = { claimId, statement, confidence, caveats, bindingHash: decision.bindingHash };
    return claimId === example ? { ...base, kind: "illustrative", disclosure } :
      { ...base, kind: "factual", scope, ...(value !== undefined ? { value } : {}), ...(unit !== undefined ? { unit } : {}) };
  });
}

function candidate(): SourceLinkedDraftProposal {
  return {
    schemaVersion: "1.0.0",
    narration: [
      { id: "n-2", kind: "factual", text: "已观测样本的均值为 11 ns。", claimIds: [fact] },
      { id: "n-1", kind: "illustrative", text: "另外，用一个假想访问演示。", claimIds: [example] },
    ],
    shots: [
      { id: "s-2", kind: "factual", intent: "标明抽样环境并展示 11 ns。", narrationIds: ["n-2"], claimIds: [fact] },
      { id: "s-1", kind: "illustrative", intent: "注明假设，和上一句实测内容对比。", narrationIds: ["n-2", "n-1"], claimIds: [example] },
    ],
  };
}
function completed(draft: unknown) {
  return new Response(JSON.stringify({ object: "response", status: "completed", model, output: [
    { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(draft) }] },
  ] }));
}
function make(fetcher: typeof fetch, change: Partial<OpenAIPlannerConfig["limits"]> = {}, receipts?: ProviderIngressReceipt[]) {
  return createOpenAISourceDraftGenerator({ model, limits: {
    timeoutMs: 2_000, maxCalls: 20, maxConcurrentCalls: 1, maxRequestBytes: 65_536,
    maxResponseBytes: 16_384, maxWireBytes: 32_768, maxOutputTokens: 512, ...change,
  } }, { apiKey, fetcher, onReceipt: receipt => { receipts?.push(receipt); } });
}

test("the draft preserves proposal order, attaches exact verified claim bindings locally and sends only the selected claim view", async () => {
  const input = fixture(), modelDraft = candidate(), claims = expectedClaims(input);
  const original = structuredClone({ ...input, sourceBytes: undefined });
  const raw = JSON.stringify(Array.from(input.sourceBytes, ([id, bytes]) => [id, Buffer.from(bytes).toString("hex")]));
  let calls = 0, wire = "";
  const receipts: ProviderIngressReceipt[] = [];
  const generator = make(async (url, init) => {
    calls++;
    assert.equal(String(url), endpoint);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + apiKey);
    wire = await new Request(endpoint, { method: "POST", body: init?.body }).text();
    return completed(modelDraft);
  }, {}, receipts);
  const captured = await generator.draft(input);
  assert.equal(calls, 1);
  const { input: wireInput, tools, tool_choice, store, stream } = JSON.parse(wire);
  assert.deepEqual([tools, tool_choice, store, stream], [[], "none", false, false]);
  assert.deepEqual(JSON.parse(wireInput), { brief, claims: claims.map(({ bindingHash: _ignored, ...claim }) => claim) });
  for (const omitted of [...sentinels, apiKey, quote, unselected, "fact-pending", "fact-rejected", ...claims.map(row => row.bindingHash)]) {
    assert.ok(!wire.includes(omitted), "Wire data must not contain unselected, raw, or local-only fields");
    assert.ok(!JSON.stringify(receipts).includes(omitted), "Receipts must stay metadata-only");
  }
  assert.deepEqual(captured, { ...modelDraft, status: "draft", episode: input.review.episode, claims });
  assert.deepEqual(receipts.map(row => row.outcome), [{ status: "succeeded" }]);
  assert.deepEqual({ ...input, sourceBytes: undefined }, original);
  assert.equal(JSON.stringify(Array.from(input.sourceBytes, ([id, bytes]) => [id, Buffer.from(bytes).toString("hex")])), raw);
});

test("empty, duplicate, unknown, pending or rejected selections cannot dispatch", async () => {
  let attempts = 0;
  const generator = make(async () => { attempts++; return completed(candidate()); });
  const input = fixture();
  const cases = [
    [[], "SOURCE_DRAFT_INPUT_INVALID"],
    [[fact, fact], "SOURCE_DRAFT_INPUT_INVALID"],
    [["  "], "SOURCE_DRAFT_INPUT_INVALID"],
    [["unknown-claim"], "SOURCE_DRAFT_CLAIM_UNAVAILABLE"],
    [["fact-pending"], "SOURCE_DRAFT_CLAIM_UNAVAILABLE"],
    [["fact-rejected"], "SOURCE_DRAFT_CLAIM_UNAVAILABLE"],
    [[fact, "fact-pending"], "SOURCE_DRAFT_CLAIM_UNAVAILABLE"],
  ] as const;
  for (const [claimIds, code] of cases) {
    await assert.rejects(() => generator.draft({ ...input, claimIds }), { code });
  }
  await assert.rejects(() => generator.draft({ ...input, brief: " " }), { code: "SOURCE_DRAFT_INPUT_INVALID" });
  assert.equal(attempts, 0);
});

test("claim material is reverified and missing evidence or stale approval fails before HTTP", async () => {
  let attempts = 0;
  const generator = make(async () => { attempts++; return completed(candidate()); });
  const missing = fixture();
  missing.sourceBytes.clear();
  await assert.rejects(() => generator.draft(missing), { code: "EDITORIAL_SOURCE_MISSING" });
  const stale = fixture();
  const record = stale.review.claims[0].review;
  if (record.status !== "approved") return assert.fail("Expected a factual approval");
  record.bindingHash = "0".repeat(64);
  await assert.rejects(() => generator.draft(stale), { code: "CLAIM_REVIEW_STALE" });
  assert.equal(attempts, 0);
});

test("malformed drafts cannot choose an approval, attach invented citations or propose an action", async () => {
  const valid = candidate();
  const malformed = [
    { ...valid, status: "approved" },
    { ...valid, claims: [{ id: "invented" }] },
    { ...valid, action: { toolId: "project.create", input: {} } },
    { ...valid, narration: [{ ...valid.narration[0], sourceIds: ["made-up"] }, valid.narration[1]] },
    { ...valid, shots: [{ ...valid.shots[0], citationIds: ["made-up"] }, valid.shots[1]] },
    { ...valid, shots: [{ ...valid.shots[0], intent: "  " }, valid.shots[1]] },
    { ...valid, narration: [] },
  ];
  for (const proposed of malformed) {
    await assert.rejects(() => make(async () => completed(proposed)).draft(fixture()), { code: "SOURCE_DRAFT_SCHEMA_INVALID" });
  }
});

test("invalid graph edges, duplicates, unselected claims or mixed-kind claim bindings cannot resolve", async () => {
  const alterations: Array<(draft: SourceLinkedDraftProposal) => void> = [
    draft => { draft.narration[0].claimIds = ["invented-claim"]; },
    draft => { draft.narration[0].claimIds = [unselected]; },
    draft => { draft.narration[0].claimIds = [fact, example]; },
    draft => { draft.shots[1].claimIds = [fact]; },
    draft => { draft.shots[1].narrationIds = ["missing-narration"]; },
    draft => { draft.narration[1].id = draft.narration[0].id; },
    draft => { draft.shots[1].id = draft.shots[0].id; },
  ];
  for (const alter of alterations) {
    const draft = candidate();
    alter(draft);
    await assert.rejects(() => make(async () => completed(draft)).draft(fixture()), { code: "SOURCE_DRAFT_REFERENCE_INVALID" });
  }
});

test("provider controls apply to the draft independently of proposal schema validation", async () => {
  const receipts: ProviderIngressReceipt[] = [];
  await assert.rejects(() => make(denied, { maxRequestBytes: 1 }, receipts).draft(fixture()), { code: "PROVIDER_REQUEST_LIMIT" });
  await assert.rejects(() => make(async () => completed(candidate()), { maxResponseBytes: 1 }, receipts).draft(fixture()),
    { code: "PROVIDER_RESPONSE_LIMIT" });
  await assert.rejects(() => make(async () => new Response(JSON.stringify({
    object: "response", status: "completed", model, output: [{ type: "function_call", name: "project.create" }],
  })), {}, receipts).draft(fixture()), { code: "PROVIDER_FAILURE" });
  assert.deepEqual(receipts.map(row => [row.attempted, row.outcome.status]),
    [[false, "rejected"], [true, "failed"], [true, "failed"]]);

  const controller = new AbortController();
  const generator = createOpenAISourceDraftGenerator({ model, limits: {
    timeoutMs: 2_000, maxCalls: 1, maxConcurrentCalls: 1, maxRequestBytes: 65_536,
    maxResponseBytes: 16_384, maxWireBytes: 32_768, maxOutputTokens: 512,
  } }, { apiKey, fetcher: async () => completed(candidate()), onReceipt: () => controller.abort() });
  await assert.rejects(() => generator.draft(fixture(), controller.signal), { code: "PROVIDER_CANCELLED" });
});
