import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ClaimReviewEntry, ClaimReviewPackage } from "../src/contracts/claim-review";
import type { EditorialEvidencePackage } from "../src/contracts/editorial-evidence";
import type { EpisodePackage } from "../src/contracts/episode";
import type { ReferenceIntakePackage } from "../src/contracts/reference-intake";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { hashEditorialEpisode, verifyEditorialEvidence } from "../src/platform/editorial-evidence";

const output = resolve("out/claim-review-evidence");
const fixturePath = "scripts/fixtures/p3-2-c/episode.json";
const pin = "221b5db3fa27f03f05f2016bb2254fc769f5c41c";
const sources = [
  { sourceId: "cache-showcase-notes", path: "docs/showcase/README.md", section: "看什么", commit: pin,
    file: "scripts/fixtures/p3-2-b/cpu-cache-showcase-readme.md", citationId: "cite-published-model", origin: "pinned-repository-copy" },
  { sourceId: "cache-storyboard", path: "docs/episodes/cpu-cache/storyboard.md", section: "Production notes", commit: pin,
    file: "scripts/fixtures/p3-2-b/cpu-cache-storyboard.md", citationId: "cite-conceptual-scope", origin: "pinned-repository-copy" },
  { sourceId: "offline-opposing-note", path: "offline-fixtures/opposing-note.md", section: "Competing estimate", commit: "4".repeat(40),
    file: "scripts/fixtures/p3-2-c/opposing-note.md", citationId: "cite-synthetic-conflicting-estimate", origin: "synthetic-http-double" },
];
const disclosure = "示意，不是硬件实测，也不推断某次访问是否命中。";
const opposingQuoteMarker = "This fabricated annotation assigns 8 normalized cost units";
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const fingerprint = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const pending = { status: "pending" } as const;
const ids = {
  model: "claim-model-cost", scope: "claim-storyboard-scope", unconfirmed: "claim-processor-conjecture",
  conflicting: "claim-compare-estimates", illustrative: "claim-illustrative-access",
};
const narrationLinks = {
  model: { narrationIds: ["narration-model"], shotIds: ["shot-assumptions", "shot-normalized-cost"],
    captionIds: ["caption-assumptions", "caption-normalized-cost"] },
  uncertainty: { narrationIds: ["narration-uncertainty"], shotIds: ["shot-review-notes"], captionIds: ["caption-review-notes"] },
  illustrative: { narrationIds: ["narration-illustration"], shotIds: ["shot-illustration"], captionIds: ["caption-illustration"] },
};
function factual(claimId: string, scope: string, citations: Extract<ClaimReviewEntry, { kind: "factual" }>["citations"]): ClaimReviewEntry {
  return { claimId, kind: "factual", scope, citations, review: pending };
}

await mkdir(output, { recursive: true });
await rm(join(output, "evidence.json"), { force: true });
const temporary = await mkdtemp(join(tmpdir(), "sciencemotion-claim-review-"));
const originalFetch = globalThis.fetch;
let phase = "setup", globalFetchAttempts = 0;
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };

try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[a-f0-9]{40}$/);
  globalThis.fetch = async () => { globalFetchAttempts++; throw new Error("Unexpected global fetch in offline acceptance"); };
  const { createGitHubResearch } = await import("../src/platform/github-research");
  const { verifyClaimReview, hashClaimReviewBinding } = await import("../src/platform/claim-review");

  phase = "legacy-episode";
  const validation = execFileSync(process.execPath, ["scripts/validate-episode.mjs", fixturePath], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 64 * 1024,
  });
  assert.match(validation, /Schema and cross-reference validation passed/);
  const episodeBytes = await readFile(fixturePath), episode = JSON.parse(decode(episodeBytes)) as EpisodePackage;
  const episodeBinding = { id: episode.episode.id, contentHash: hashEditorialEpisode(episode) };
  assert.deepEqual(episode.claims.map(claim => claim.id), Object.values(ids));
  assert.deepEqual(episode.sources.map(source => source.id), sources.map(source => source.sourceId));

  phase = "github-research-and-retention";
  const owner = "xxbo", repository = "ScienceMotion-AI";
  const localSources = await Promise.all(sources.map(async row => {
    const bytes = await readFile(row.file);
    const blobSha = execFileSync("git", ["hash-object", "--stdin"], { input: bytes, encoding: "utf8", timeout: 5000 }).trim();
    assert.match(blobSha, /^[a-f0-9]{40}$/);
    return { ...row, bytes, blobSha };
  }));
  const intake: ReferenceIntakePackage = { schemaVersion: "1.0.0", sources: localSources.map((row, index) => ({
    id: row.sourceId, title: episode.sources[index].title, reference: episode.sources[index].url, version: row.commit,
    locators: [{ kind: "section", section: row.section }],
  })) };
  const mockedRequests: { sourceId: string; commit: string; path: string }[] = [];
  const research = createGitHubResearch({
    owner, repository,
    bindings: localSources.map(({ sourceId, commit, path }, index) => ({ sourceId, commit, path, reference: intake.sources[index].reference })),
    limits: { timeoutMs: 3000, maxRequestBytes: 2048, maxResponseBytes: 16_384, maxCalls: 3, maxConcurrentCalls: 1,
      maxWireBytes: 16_384, maxSourceBytes: 8192, maxExtractBytes: 1024 },
  }, intake, async (input, options) => {
    const request = new Request(input, options);
    const row = localSources.find(source => request.url ===
      `https://api.github.com/repos/${owner}/${repository}/contents/${source.path}?ref=${source.commit}`);
    assert.ok(row, "Only the exact pinned offline source may reach the transport");
    assert.deepEqual([request.method, request.credentials, request.redirect, request.headers.get("Authorization")], ["GET", "omit", "error", null]);
    mockedRequests.push({ sourceId: row.sourceId, commit: row.commit, path: row.path });
    return new Response(JSON.stringify({ type: "file", path: row.path, encoding: "base64", size: row.bytes.length,
      sha: row.blobSha, content: row.bytes.toString("base64") }), { headers: { "Content-Type": "application/json" } });
  });

  const artifactDirectory = join(temporary, "captures");
  const store = new FileSystemArtifactStore(artifactDirectory);
  const captures: EditorialEvidencePackage["sources"] = [], citations: EditorialEvidencePackage["citations"] = [];
  const captured = [];
  const excerpts = [/50%、90%、99% 命中率对应 11、6、2、1\.1/, /conceptual, not a cycle-accurate depiction/, /This fabricated annotation assigns 8 normalized cost units/];
  for (const [index, row] of localSources.entries()) {
    const found = await research.retrieve(row.sourceId, 0);
    assert.equal(found.status, "resolved");
    assert.equal(found.sourceId, row.sourceId);
    assert.deepEqual(found.source, { owner, repository, path: row.path, commit: row.commit, blobSha: row.blobSha,
      permalink: `https://github.com/${owner}/${repository}/blob/${row.commit}/${row.path}`, mediaType: "text/markdown", ...fingerprint(row.bytes) });
    assert.deepEqual(found.receipt.outcome, { status: "succeeded" });
    assert.deepEqual(found.receipt.adapter, { id: "github.contents", version: "1.0.0" });
    assert.match(found.locator.quote, excerpts[index]);
    assert.equal(decode(row.bytes).split("\n").slice(found.locator.startLine - 1, found.locator.endLine).join("\n"), found.locator.quote);
    const stored = await store.put({ bytes: row.bytes, kind: "document", mediaType: found.source.mediaType });
    const artifactId = `sha256:${found.source.sha256}` as const;
    assert.equal(stored.id, artifactId);
    assert.equal(stored.sizeBytes, found.source.byteLength);
    const capture = { sourceId: found.sourceId, artifactId, byteLength: found.source.byteLength, mediaType: found.source.mediaType };
    captures.push(capture);
    citations.push({ id: row.citationId, sourceId: row.sourceId, locator: found.locator });
    const { kind, startLine, endLine, quote } = found.locator;
    captured.push({ fixturePath: row.file, origin: row.origin, source: found.source, capture, citationId: row.citationId,
      locator: { kind, startLine, endLine, ...fingerprint(Buffer.from(quote)) } });
  }
  assert.equal(mockedRequests.length, 3);
  const retained = new Map<string, Uint8Array>(), freshStore = new FileSystemArtifactStore(artifactDirectory);
  for (const [index, capture] of captures.entries()) {
    const bytes = await freshStore.read(capture.artifactId);
    assert.ok(bytes && Buffer.from(bytes).equals(localSources[index].bytes));
    retained.set(capture.artifactId, bytes);
  }
  const evidence: EditorialEvidencePackage = {
    schemaVersion: "1.0.0", episode: episodeBinding, sources: captures, citations,
    claims: [
      { claimId: ids.model, kind: "factual", citationIds: [citations[0].id], review: pending },
      { claimId: ids.scope, kind: "factual", citationIds: [citations[1].id], review: pending },
      { claimId: ids.unconfirmed, kind: "factual", citationIds: [citations[0].id, citations[1].id], review: pending },
      { claimId: ids.conflicting, kind: "factual", citationIds: [citations[0].id, citations[2].id], review: pending },
      { claimId: ids.illustrative, kind: "illustrative", citationIds: [], disclosure, review: pending },
    ],
  };

  phase = "claim-links-and-reviews";
  const base = verifyEditorialEvidence(episode, evidence, retained);
  assert.deepEqual(base.summary, { factual: 4, illustrative: 1, pending: 5, approved: 0, rejected: 0 });
  const scope = "仅限仓库样片的简化缓存模型：查找成本 1，未命中额外成本 10，命中率 50%。";
  const assessment: ClaimReviewPackage = { schemaVersion: "1.0.0", episode: episodeBinding, claims: [
    factual(ids.model, scope, [{ citationId: citations[0].id, relation: "supports" }]),
    factual(ids.scope, "仅描述分镜文档声明的图示用途。", [{ citationId: citations[1].id, relation: "supports" }]),
    factual(ids.unconfirmed, "对某一未指定的真实处理器所作的猜想。", [
      { citationId: citations[0].id, relation: "context" }, { citationId: citations[1].id, relation: "context" },
    ]),
    factual(ids.conflicting, "只比较教学练习中相同查找成本、未命中成本和命中率下的两份材料。", [
      { citationId: citations[0].id, relation: "supports" }, { citationId: citations[2].id, relation: "contradicts" },
    ]),
    { claimId: ids.illustrative, kind: "illustrative", review: pending },
  ] };
  const originalInputs = serialize({ episode, evidence, assessment });
  const before = verifyClaimReview(episode, evidence, retained, assessment);
  const expectedEvidence = { supported: 2, unconfirmed: 1, conflicting: 1, illustrative: 1 };
  assert.deepEqual(before.summary, { evidence: expectedEvidence, reviews: { pending: 5, approved: 0, rejected: 0 } });
  assert.deepEqual(before.claims.map(row => row.evidenceState), ["supported", "supported", "unconfirmed", "conflicting", "illustrative"]);
  function decide(value: ClaimReviewPackage, claimId: string, status: "approved" | "rejected") {
    const row = value.claims.find(entry => entry.claimId === claimId);
    assert.ok(row);
    const bindingHash = hashClaimReviewBinding(episode, evidence, row);
    row.review = { status, reviewerId: "offline-fixture-reviewer", reviewedAt: "2026-12-03T00:00:00Z", bindingHash,
      note: "Synthetic fixture decision for local acceptance only." };
    assert.equal(hashClaimReviewBinding(episode, evidence, row), bindingHash);
  }
  const reviewed = structuredClone(assessment);
  decide(reviewed, ids.model, "approved");
  decide(reviewed, ids.conflicting, "rejected");
  const after = verifyClaimReview(episode, evidence, retained, reviewed);
  assert.deepEqual(after.episode, episodeBinding);
  assert.deepEqual(after.summary, { evidence: expectedEvidence, reviews: { pending: 3, approved: 1, rejected: 1 } });
  assert.deepEqual(after.claims.map(row => row.review.status), ["approved", "pending", "pending", "rejected", "pending"]);
  assert.deepEqual(after.claims.map(row => row.dependents), [narrationLinks.model, narrationLinks.model,
    narrationLinks.uncertainty, narrationLinks.uncertainty, narrationLinks.illustrative]);
  assert.deepEqual(after.claims.map(row => row.dependents), before.claims.map(row => row.dependents));
  assert.deepEqual(after.claims.map(row => row.bindingHash), before.claims.map(row => row.bindingHash));
  const [model, storyboard, unconfirmed, conflict, illustration] = after.claims;
  assert.equal(model.kind, "factual");
  assert.deepEqual([model.scope, model.value, model.unit, model.caveats], [scope, 6, "归一化访问成本单位", episode.claims[0].caveats]);
  assert.deepEqual(storyboard.review, pending, "Supporting evidence neither records nor implies a review decision");
  assert.deepEqual(unconfirmed.citations.map(row => row.relation), ["context", "context"]);
  assert.deepEqual(conflict.citations.map(row => [row.sourceId, row.relation]), [
    [sources[0].sourceId, "supports"], [sources[2].sourceId, "contradicts"],
  ]);
  assert.deepEqual(conflict.citations.map(row => row.locator), [citations[0].locator, citations[2].locator]);
  assert.equal(illustration.kind, "illustrative");
  assert.equal(illustration.disclosure, disclosure);
  assert.deepEqual(illustration.citations, []);

  phase = "negative-review-boundaries";
  const partial = structuredClone(assessment);
  const partialEntry = partial.claims.find(row => row.claimId === ids.unconfirmed);
  assert.equal(partialEntry?.kind, "factual");
  partialEntry.citations[0].relation = "supports";
  const partialTrace = verifyClaimReview(episode, evidence, retained, partial).claims.find(row => row.claimId === ids.unconfirmed);
  assert.equal(partialTrace?.evidenceState, "unconfirmed");
  assert.deepEqual(partialTrace.review, pending);

  const negativeCases: { scenario: string; code: string }[] = [];
  function reject(scenario: string, code: string, variant: unknown, editorial = evidence) {
    assert.throws(() => verifyClaimReview(episode, editorial, retained, variant), { code });
    negativeCases.push({ scenario, code });
  }
  for (const [label, claimId] of [["unconfirmed", ids.unconfirmed], ["conflicting", ids.conflicting]]) {
    const invalid = structuredClone(assessment);
    decide(invalid, claimId, "approved");
    reject("approve-" + label, "CLAIM_REVIEW_APPROVAL_INVALID", invalid);
  }
  const missing = structuredClone(assessment);
  const incomplete = missing.claims.find(row => row.claimId === ids.conflicting);
  assert.equal(incomplete?.kind, "factual");
  incomplete.citations.pop();
  reject("omit-contradicting-assessment", "CLAIM_REVIEW_REFERENCE_INVALID", missing);

  const duplicated = structuredClone(assessment);
  const duplicate = duplicated.claims.find(row => row.claimId === ids.conflicting);
  assert.equal(duplicate?.kind, "factual");
  duplicate.citations.push({ citationId: citations[0].id, relation: "context" });
  reject("assess-citation-twice", "CLAIM_REVIEW_REFERENCE_INVALID", duplicated);

  const stale = structuredClone(reviewed);
  assert.equal(stale.claims[0].kind, "factual");
  stale.claims[0].scope += " 并拟外推到未限定的工作负载。";
  reject("reuse-approval-with-changed-scope", "CLAIM_REVIEW_STALE", stale);
  reject("claim-downstream-approval-authority", "CLAIM_REVIEW_SCHEMA_INVALID", { ...reviewed, approveDescendants: true });

  const falseQuote = structuredClone(evidence);
  assert.equal(falseQuote.citations[2].locator.kind, "utf8-lines");
  falseQuote.citations[2].locator.quote += " Fabricated quote suffix.";
  reject("substitute-captured-quote", "EDITORIAL_LOCATOR_MISMATCH", assessment, falseQuote);

  phase = "redacted-trace-evidence";
  assert.equal(serialize({ episode, evidence, assessment }), originalInputs);
  assert.deepEqual(verifyEditorialEvidence(episode, evidence, retained), base);
  assert.deepEqual(await readFile(fixturePath), episodeBytes);
  for (const [index, src] of localSources.entries()) {
    assert.deepEqual(await readFile(src.file), src.bytes);
    const retainedBytes = await freshStore.read(captures[index].artifactId);
    assert.ok(retainedBytes && Buffer.from(retainedBytes).equals(src.bytes));
    assert.ok(Buffer.from(retained.get(captures[index].artifactId)!).equals(src.bytes));
  }
  assert.equal(mockedRequests.length, 3);
  assert.equal(globalFetchAttempts, 0);

  const archive = {
    schemaVersion: "1.0.0", status: "passed", checkout, mode: "offline-http-double-and-local-claim-review",
    episode: { fixturePath, ...episodeBinding, ...fingerprint(episodeBytes), existingValidatorPassed: true },
    captured, before: before.summary, after: after.summary,
    claims: after.claims.map(row => ({
      claimId: row.claimId, kind: row.kind, evidenceState: row.evidenceState, reviewStatus: row.review.status,
      bindingHash: row.bindingHash, statement: row.statement, confidence: row.confidence, caveats: row.caveats,
      ...(row.value !== undefined && { value: row.value }), ...(row.unit !== undefined && { unit: row.unit }),
      ...(row.kind === "factual" ? { scope: row.scope } : { disclosure: row.disclosure }),
      citations: row.citations.map(citation => ({ citationId: citation.citationId, sourceId: citation.sourceId,
        relation: citation.relation, artifactId: citation.capture.artifactId })),
      dependents: row.dependents,
    })),
    negativeCases,
    transport: { mockedRequests, globalFetchAttempts },
    checks: { inputsUnchanged: true, retainedSourceBytesUnchanged: true, existingEditorialDecisionStateUnchanged: true,
      partialSourceSupportStillUnconfirmed: true, claimDecisionsDoNotApproveDependents: true },
  };
  assert.equal(serialize(archive).includes(opposingQuoteMarker), false, "Raw source extracts should not enter the archive");
  Object.assign(report, archive);
  console.log("Verified offline claim scope, support and conflict, explicit reviews, and dependent narration/shot/caption links without downstream approval.");
} catch {
  Object.assign(report, { status: "failed", phase });
  throw new Error("Claim review acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  try { await writeFile(join(output, "evidence.json"), serialize(report)); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}
