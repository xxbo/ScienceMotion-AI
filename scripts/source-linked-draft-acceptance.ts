import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ClaimReviewEntry, ClaimReviewPackage } from "../src/contracts/claim-review";
import type { EditorialEvidencePackage } from "../src/contracts/editorial-evidence";
import type { EpisodePackage } from "../src/contracts/episode";
import type { ProviderIngressReceipt } from "../src/contracts/provider-ingress";
import type { SourceDraftClaim } from "../src/contracts/source-linked-draft";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { hashClaimReviewBinding, verifyClaimReview } from "../src/platform/claim-review";
import { hashEditorialEpisode, verifyEditorialEvidence } from "../src/platform/editorial-evidence";

const output = resolve("out/source-linked-draft-evidence");
const fixturePath = "scripts/fixtures/p3-2-c/episode.json";
const adapter = { id: "openai.responses", version: "1.0.0" };
const model = "gpt-4o-mini", endpoint = "https://api.openai.com/v1/responses";
const limits = { timeoutMs: 3000, maxRequestBytes: 16_384, maxResponseBytes: 4096, maxCalls: 1, maxConcurrentCalls: 1,
  maxWireBytes: 16_384, maxOutputTokens: 256 };
const claims = { numeric: "claim-model-cost", independent: "claim-storyboard-scope", pending: "claim-processor-conjecture",
  conflicting: "claim-compare-estimates", illustration: "claim-illustrative-access" };
const claimIds = [claims.illustration, claims.numeric]; // Deliberate caller order differs from Episode order.
const marker = { key: "sk-offline-source-draft-fixture-fake-key", brief: "OFFLINE_DRAFT_BRIEF_CANARY",
  reviewer: "offline-private-reviewer-canary", note: "OFFLINE_PRIVATE_APPROVAL_NOTE_CANARY",
  rawSource: "This fabricated annotation assigns 8 normalized cost units",
  novelClaim: "invented-provider-only-claim", fakeCitation: "invented-local-citation",
  modelText: "OFFLINE_DRAFT_PROPOSED_TEXT_CANARY" };
const brief = "草拟两个片段，区分带单位的教学模型与显式标注的示意。 " + marker.brief;
const approvedDisclosure = "示意，不是硬件实测，也不推断某次访问是否命中。";
const scope = "仅限仓库样片的简化缓存模型：查找成本 1，未命中额外成本 10，命中率 50%。";
const pending = { status: "pending" } as const;
const captures = [
  { sourceId: "cache-showcase-notes", citationId: "cite-published-model",
    file: "scripts/fixtures/p3-2-b/cpu-cache-showcase-readme.md", startLine: 9, endLine: 19 },
  { sourceId: "cache-storyboard", citationId: "cite-conceptual-scope",
    file: "scripts/fixtures/p3-2-b/cpu-cache-storyboard.md", startLine: 15, endLine: 20 },
  { sourceId: "offline-opposing-note", citationId: "cite-synthetic-conflicting-estimate",
    file: "scripts/fixtures/p3-2-c/opposing-note.md", startLine: 3, endLine: 6 },
];
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const print = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const textFingerprint = (text: string) => print(Buffer.from(text));

await mkdir(output, { recursive: true });
await rm(join(output, "evidence.json"), { force: true });
const directory = await mkdtemp(join(tmpdir(), "sciencemotion-source-draft-"));
const originalFetch = globalThis.fetch;
let phase = "setup", globalFetchAttempts = 0;
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };

try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[0-9a-f]{40}$/);
  globalThis.fetch = async () => { globalFetchAttempts++; throw new Error("Unexpected network access"); };
  const { createOpenAISourceDraftGenerator } = await import("../src/platform/source-linked-draft");

  phase = "verify-retained-episode-and-claims";
  const episodeBytes = await readFile(fixturePath), episode = JSON.parse(decode(episodeBytes)) as EpisodePackage;
  const episodeId = episode.episode.id;
  const identity = { id: episodeId, contentHash: hashEditorialEpisode(episode) };
  assert.deepEqual(episode.claims.map(row => row.id), Object.values(claims));
  const artifacts = join(directory, "retained");
  const writer = new FileSystemArtifactStore(artifacts);
  const files: (typeof captures[number] & { bytes: Buffer; artifactId: `sha256:${string}` })[] = [];
  const evidence: EditorialEvidencePackage = { schemaVersion: "1.0.0", episode: identity, sources: [], citations: [],
    claims: [
      { claimId: claims.numeric, kind: "factual", citationIds: [captures[0].citationId], review: pending },
      { claimId: claims.independent, kind: "factual", citationIds: [captures[1].citationId], review: pending },
      { claimId: claims.pending, kind: "factual", citationIds: [captures[0].citationId, captures[1].citationId], review: pending },
      { claimId: claims.conflicting, kind: "factual", citationIds: [captures[0].citationId, captures[2].citationId], review: pending },
      { claimId: claims.illustration, kind: "illustrative", citationIds: [], disclosure: approvedDisclosure, review: pending },
    ],
  };
  for (const row of captures) {
    const bytes = await readFile(row.file), fingerprint = print(bytes), artifactId = `sha256:${fingerprint.sha256}` as const;
    const stored = await writer.put({ bytes, kind: "document", mediaType: "text/markdown" });
    assert.equal(stored.id, artifactId);
    const quote = decode(bytes).split("\n").slice(row.startLine - 1, row.endLine).join("\n");
    evidence.sources.push({ sourceId: row.sourceId, artifactId, byteLength: bytes.length, mediaType: "text/markdown" });
    evidence.citations.push({ id: row.citationId, sourceId: row.sourceId, locator: { kind: "utf8-lines", startLine: row.startLine, endLine: row.endLine, quote } });
    files.push({ ...row, bytes, artifactId });
  }
  const retained = new FileSystemArtifactStore(artifacts), sourceBytes = new Map<string, Uint8Array>();
  for (const row of files) {
    const bytes = await retained.read(row.artifactId);
    assert.ok(bytes && Buffer.from(bytes).equals(row.bytes));
    sourceBytes.set(row.artifactId, bytes);
  }
  const material = await retained.list();
  const legacy = verifyEditorialEvidence(episode, evidence, sourceBytes);
  assert.equal(legacy.summary.pending, 5);

  const review: ClaimReviewPackage = { schemaVersion: "1.0.0", episode: identity, claims: [
    { claimId: claims.numeric, kind: "factual", scope, citations: [{ citationId: captures[0].citationId, relation: "supports" }], review: pending },
    { claimId: claims.independent, kind: "factual", scope: "仅描述分镜文档声明的图示用途。",
      citations: [{ citationId: captures[1].citationId, relation: "supports" }], review: pending },
    { claimId: claims.pending, kind: "factual", scope: "任何实测处理器的试探性推断，未获支持。",
      citations: captures.slice(0, 2).map(row => ({ citationId: row.citationId, relation: "context" })), review: pending },
    { claimId: claims.conflicting, kind: "factual", scope: "同一教学模型输入下的互相冲突估算。",
      citations: [{ citationId: captures[0].citationId, relation: "supports" }, { citationId: captures[2].citationId, relation: "contradicts" }],
      review: pending },
    { claimId: claims.illustration, kind: "illustrative", review: pending },
  ] };
  function recordDecision(entry: ClaimReviewEntry, status: "approved" | "rejected") {
    entry.review = { status, reviewerId: marker.reviewer, note: marker.note, reviewedAt: "2026-12-03T00:00:00Z",
      bindingHash: hashClaimReviewBinding(episode, evidence, entry) };
  }
  for (const entry of review.claims) {
    if ([claims.numeric, claims.independent, claims.illustration].includes(entry.claimId)) recordDecision(entry, "approved");
    if (entry.claimId === claims.conflicting) recordDecision(entry, "rejected");
  }
  const verified = verifyClaimReview(episode, evidence, sourceBytes, review);
  assert.deepEqual(verified.summary, { evidence: { supported: 2, unconfirmed: 1, conflicting: 1, illustrative: 1 },
    reviews: { pending: 1, approved: 3, rejected: 1 } });
  const expectedClaims = claimIds.map((id): SourceDraftClaim => {
    const row = verified.claims.find(claim => claim.claimId === id);
    assert.ok(row && row.review.status === "approved");
    const common = { claimId: row.claimId, statement: row.statement, confidence: row.confidence, caveats: row.caveats,
      ...(row.value !== undefined && { value: row.value }), ...(row.unit !== undefined && { unit: row.unit }),
      bindingHash: row.bindingHash };
    return row.kind === "factual" ? { ...common, kind: row.kind, scope: row.scope } : { ...common, kind: row.kind, disclosure: row.disclosure };
  });
  const expectedWireClaims = expectedClaims.map(({ bindingHash: _localOnly, ...row }) => row);
  const [expectedIllustration, expectedNumeric] = expectedClaims;
  assert.equal(expectedIllustration.kind, "illustrative");
  assert.equal(expectedNumeric.kind, "factual");
  assert.deepEqual([expectedNumeric.value, expectedNumeric.unit, expectedNumeric.scope,
    expectedIllustration.disclosure], [6, "归一化访问成本单位", scope, approvedDisclosure]);
  const original = serialize({ episode, evidence, review, brief, claimIds });
  const sourceInventory = [...sourceBytes].map(([id, bytes]) => ({ id, ...print(bytes) }));
  const input = { brief, claimIds, episode, evidence, sourceBytes, review };
  type Input = Parameters<ReturnType<typeof createOpenAISourceDraftGenerator>["draft"]>[0];

  const proposed = {
    schemaVersion: "1.0.0",
    narration: [
      { id: "draft-factual-line", kind: "factual", text: "在这个简化模型里，五成命中率得到六个归一化成本单位。 " + marker.modelText,
        claimIds: [claims.numeric] },
      { id: "draft-illustrative-line", kind: "illustrative", text: "按 A、B、A 访问。示意，不是硬件实测。", claimIds: [claims.illustration] },
    ],
    shots: [
      { id: "draft-factual-shot", kind: "factual", intent: "标注五成命中率、成本单位和教学范围。", narrationIds: ["draft-factual-line"], claimIds: [claims.numeric] },
      { id: "draft-illustrative-shot", kind: "illustrative", intent: "画 A、B、A 并标注为示意。", narrationIds: ["draft-illustrative-line"], claimIds: [claims.illustration] },
    ],
  };

  type Outcome = { code?: string; requests?: 0 | 1; providerRefusal?: boolean };
  const scenarios: { scenario: string; httpRequests: number; code?: string;
    receipt?: Pick<ProviderIngressReceipt, "attempted" | "outcome" | "request" | "output"> }[] = [];
  const invocationIds = new Set<string>(), wireFingerprints: ReturnType<typeof print>[] = [];
  const envelope = (text: string, refused: boolean) => ({ object: "response", status: "completed", model,
    output: [{ type: "message", role: "assistant", status: "completed", content: refused ?
      [{ type: "refusal", refusal: marker.modelText }] : [{ type: "output_text", text }] }] });
  async function exercise(scenario: string, selection: Input, text: string, expected: Outcome = {}) {
    const receipts: ProviderIngressReceipt[] = [];
    let attempts = 0;
    let requestFingerprint: ReturnType<typeof print> | undefined;
    const generator = createOpenAISourceDraftGenerator({ model, limits }, {
      apiKey: marker.key,
      onReceipt(receipt) { receipts.push(receipt); },
      async fetcher(source, init) {
        attempts++;
        const request = new Request(source, init);
        assert.deepEqual([request.url, request.method, request.redirect, request.credentials], [endpoint, "POST", "error", "omit"]);
        assert.equal(request.headers.get("Authorization"), "Bearer " + marker.key);
        assert.equal(request.headers.get("Content-Type"), "application/json");
        const actual = new Uint8Array(await request.arrayBuffer()), body = decode(actual);
        for (const omitted of [marker.key, marker.reviewer, marker.note, marker.rawSource, episodeId,
          claims.independent, claims.pending, claims.conflicting, ...captures.map(row => row.citationId),
          ...files.map(row => row.artifactId), ...expectedClaims.map(row => row.bindingHash)]) {
          assert.equal(body.includes(omitted), false, "Request must not transmit unselected or local-only data");
        }
        const { input: supplied, instructions, ...settings } = JSON.parse(body);
        assert.equal(typeof instructions, "string");
        assert.ok(instructions.trim().length > 0);
        assert.equal(typeof supplied, "string");
        assert.deepEqual(JSON.parse(supplied), { brief, claims: expectedWireClaims });
        assert.deepEqual(settings, { model, store: false, stream: false, max_output_tokens: limits.maxOutputTokens,
          tools: [], tool_choice: "none", text: { format: { type: "json_object" } } });
        requestFingerprint = print(actual);
        wireFingerprints.push(requestFingerprint);
        return new Response(JSON.stringify(envelope(text, !!expected.providerRefusal)), { headers: { "Content-Type": "application/json" } });
      },
    });
    const draft = generator.draft(selection);
    let accepted: Awaited<typeof draft> | undefined;
    if (expected.code) {
      await assert.rejects(draft, error => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, expected.code);
        for (const canary of Object.values(marker)) assert.equal(error.message.includes(canary), false);
        return true;
      });
    } else accepted = await draft;

    const count = expected.requests ?? 1;
    assert.equal(attempts, count);
    assert.equal(receipts.length, count);
    assert.equal(requestFingerprint !== undefined, count === 1);
    const receipt = receipts[0];
    if (receipt) {
      assert.deepEqual(receipt.adapter, adapter);
      assert.equal(receipt.attempted, true);
      assert.match(receipt.invocationId, /^[a-f0-9-]{36}$/);
      assert.equal(invocationIds.has(receipt.invocationId), false);
      invocationIds.add(receipt.invocationId);
      assert.deepEqual(receipt.request, requestFingerprint);
      assert.deepEqual(receipt.outcome, expected.providerRefusal ? { status: "failed", code: "PROVIDER_FAILURE" } : { status: "succeeded" });
      if (expected.providerRefusal) assert.equal(Object.hasOwn(receipt, "output"), false);
      else assert.deepEqual(receipt.output, textFingerprint(text));
      for (const canary of Object.values(marker)) assert.equal(serialize(receipt).includes(canary), false);
    }
    scenarios.push({ scenario, httpRequests: count, ...(expected.code && { code: expected.code }),
      ...(receipt && { receipt: { attempted: receipt.attempted, outcome: receipt.outcome, request: receipt.request,
        ...(receipt.output && { output: receipt.output }) } }) });
    return accepted;
  }

  phase = "selected-source-linked-draft";
  const JSONDraft = JSON.stringify(proposed);
  const accepted = await exercise("approved-selection-yields-draft", input, JSONDraft);
  assert.ok(accepted);
  assert.deepEqual(accepted, { ...proposed, status: "draft", episode: identity, claims: expectedClaims });
  assert.deepEqual(accepted.claims.map(claim => claim.claimId), claimIds);
  assert.match(accepted.narration[1].text, /示意，不是硬件实测/);

  phase = "pretransport-claim-and-evidence-gates";
  const beforeTransport = (scenario: string, variant: Input, code: string) => exercise(scenario, variant, JSONDraft, { code, requests: 0 });
  await beforeTransport("empty-selection", { ...input, claimIds: [] }, "SOURCE_DRAFT_INPUT_INVALID");
  await beforeTransport("duplicate-selection", { ...input, claimIds: [claims.numeric, claims.numeric] }, "SOURCE_DRAFT_INPUT_INVALID");
  await beforeTransport("unknown-selection", { ...input, claimIds: [marker.novelClaim] }, "SOURCE_DRAFT_CLAIM_UNAVAILABLE");
  await beforeTransport("unconfirmed-pending-selection", { ...input, claimIds: [claims.pending] }, "SOURCE_DRAFT_CLAIM_UNAVAILABLE");
  await beforeTransport("conflicting-rejected-selection", { ...input, claimIds: [claims.conflicting] }, "SOURCE_DRAFT_CLAIM_UNAVAILABLE");
  const pendingSupported = structuredClone(review);
  pendingSupported.claims[1].review = pending;
  await beforeTransport("supported-but-not-approved", { ...input, review: pendingSupported, claimIds: [claims.independent] },
    "SOURCE_DRAFT_CLAIM_UNAVAILABLE");
  const pendingIllustration = structuredClone(review);
  pendingIllustration.claims[4].review = pending;
  await beforeTransport("disclosed-but-not-approved-illustration", { ...input, review: pendingIllustration }, "SOURCE_DRAFT_CLAIM_UNAVAILABLE");
  const stale = structuredClone(review);
  assert.equal(stale.claims[0].kind, "factual");
  stale.claims[0].scope += " 尝试外推到另一个未核实的工作负载。";
  await beforeTransport("stale-selected-review", { ...input, review: stale }, "CLAIM_REVIEW_STALE");
  const missing = new Map(sourceBytes);
  assert.ok(missing.delete(files[0].artifactId));
  await beforeTransport("missing-retained-source", { ...input, sourceBytes: missing }, "EDITORIAL_SOURCE_MISSING");

  phase = "validate-model-output-without-authority";
  async function rejects(scenario: string, mutate: (draft: typeof proposed) => unknown, code = "SOURCE_DRAFT_REFERENCE_INVALID") {
    await exercise(scenario, input, JSON.stringify(mutate(structuredClone(proposed))), { code });
  }
  await rejects("model-invents-claim", draft => { draft.narration[0].claimIds = [marker.novelClaim]; return draft; });
  await rejects("model-selects-approved-but-unselected-claim", draft => { draft.shots[0].claimIds = [claims.independent]; return draft; });
  await rejects("model-uses-citation-id-as-claim", draft => { draft.narration[0].claimIds = [captures[0].citationId]; return draft; });
  await rejects("model-adds-invented-citations-field", draft => {
    draft.narration[0] = Object.assign(draft.narration[0], { citationIds: [marker.fakeCitation] }); return draft;
  }, "SOURCE_DRAFT_SCHEMA_INVALID");
  await rejects("factual-line-links-illustration", draft => { draft.narration[0].claimIds = [claims.illustration]; return draft; });
  await rejects("illustrative-shot-links-factual-claim", draft => { draft.shots[1].claimIds = [claims.numeric]; return draft; });
  await rejects("shot-links-nonexistent-narration", draft => { draft.shots[0].narrationIds = ["unknown-model-narration"]; return draft; });
  await rejects("duplicate-narration-id", draft => { draft.narration[1].id = draft.narration[0].id; return draft; });
  await rejects("model-assigns-approval-status", draft => ({ ...draft, status: "approved" }), "SOURCE_DRAFT_SCHEMA_INVALID");
  await rejects("model-fabricates-local-trace", draft => ({ ...draft, claims: [{ claimId: claims.numeric, bindingHash: "9".repeat(64) }] }),
    "SOURCE_DRAFT_SCHEMA_INVALID");
  await exercise("malformed-model-json", input, "{", { code: "SOURCE_DRAFT_SCHEMA_INVALID" });
  await exercise("provider-refusal", input, JSONDraft, { code: "PROVIDER_FAILURE", providerRefusal: true });

  phase = "retained-inputs-and-redacted-report";
  assert.equal(serialize({ episode, evidence, review, brief, claimIds }), original);
  assert.deepEqual(await readFile(fixturePath), episodeBytes);
  assert.deepEqual(verifyEditorialEvidence(episode, evidence, sourceBytes), legacy);
  assert.deepEqual(verifyClaimReview(episode, evidence, sourceBytes, review), verified);
  assert.deepEqual([...sourceBytes].map(([id, bytes]) => ({ id, ...print(bytes) })), sourceInventory);
  assert.deepEqual(await retained.list(), material);
  assert.deepEqual(await readdir(directory), ["retained"]);
  for (const row of files) {
    assert.deepEqual(await readFile(row.file), row.bytes);
    assert.ok(Buffer.from((await retained.read(row.artifactId))!).equals(row.bytes));
  }
  assert.equal(scenarios.length, 22);
  assert.equal(wireFingerprints.length, 13);
  assert.equal(new Set(wireFingerprints.map(row => row.sha256)).size, 1);
  assert.equal(globalFetchAttempts, 0);
  const archive = {
    schemaVersion: "1.0.0", status: "passed", checkout, mode: "offline-http-double",
    adapter, model,
    fixture: { path: fixturePath, episode: identity, ...print(episodeBytes), retainedCaptures: files.length },
    selectedClaimIds: claimIds,
    selectedClaims: accepted.claims,
    excludedClaims: verified.claims.filter(row => !claimIds.includes(row.claimId)).map(row => ({
      claimId: row.claimId, kind: row.kind, reviewStatus: row.review.status, evidenceState: row.evidenceState,
    })),
    draft: { status: accepted.status, episode: accepted.episode,
      narration: accepted.narration.map(({ text, ...row }) => ({ ...row, textFingerprint: textFingerprint(text) })),
      shots: accepted.shots.map(({ intent, ...row }) => ({ ...row, intentFingerprint: textFingerprint(intent) })) },
    scenarios,
    transport: { endpoint, method: "POST", requests: wireFingerprints.length, globalFetchAttempts, requestFingerprint: wireFingerprints[0],
      providerToolsDisabled: true, onlySelectedClaimsSent: true, localBindingHashesOmitted: true, rawApprovalAndSourceOmitted: true },
    checks: { inputsUnchanged: true, retainedArtifactsUnchanged: true, claimChoiceOrderPreserved: true,
      providerDidNotGrantApproval: true, noHostSessionOrToolInvocations: true },
  };
  for (const value of Object.values(marker)) assert.equal(serialize(archive).includes(value), false);
  Object.assign(report, archive);
  console.log("Verified approved source selection, validated draft links, and rejection of stale evidence or model authority offline.");
} catch {
  Object.assign(report, { status: "failed", phase });
  throw new Error("Offline source-linked draft acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  try { await writeFile(join(output, "evidence.json"), serialize(report)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
