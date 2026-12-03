import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ClaimReviewPackage, ClaimReviewTrace } from "../src/contracts/claim-review";
import type { ClaimReviewRevisionInput } from "../src/contracts/claim-review-update";
import type { EditorialClaimReview, EditorialEvidencePackage, EditorialLocator, EditorialSourceCapture } from "../src/contracts/editorial-evidence";
import type { EpisodePackage } from "../src/contracts/episode";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { hashEditorialEpisode, verifyEditorialEvidence } from "../src/platform/editorial-evidence";

const destination = resolve("out/claim-review-update-evidence");
const fixture = "scripts/fixtures/p3-2-d";
const modelId = "claim-model-mean", ownId = "claim-model-limits";
const modelSourceId = "synthetic-worksheet", ownSourceId = "synthetic-independent-method";
const modelCitation = "cite-worksheet-mean", independentCitation = "cite-independent-method";
const scope = "Synthetic model only: 50% hit rate, lookup cost 1, miss penalty 10.";
const caveats = ["Normalized illustration, not a measured processor latency."];
const unit = "normalized cost units";
const pending = { status: "pending" } as const;
const formula = { lookupCost: 1, missPenalty: 10, hitRate: 0.5 };
const expectedValue = formula.lookupCost + (1 - formula.hitRate) * formula.missPenalty;
const timestamp = "2026-12-03T00:00:00Z";
const fingerprint = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

const docs = [
  { sourceId: modelSourceId, version: "v1-superseded", file: "worksheet-v1-superseded.md", citationId: modelCitation, start: 3, end: 7 },
  { sourceId: modelSourceId, version: "v2-corrected", file: "worksheet-v2-corrected.md", citationId: modelCitation, start: 3, end: 7 },
  { sourceId: ownSourceId, version: "v1-unchanged", file: "independent-method.md", citationId: independentCitation, start: 3, end: 6 },
];
type Capture = (typeof docs)[number] & { fixturePath: string; bytes: Buffer; capture: EditorialSourceCapture; locator: EditorialLocator };

function asEpisode(model: Capture, independent: Capture, value: number): EpisodePackage {
  const estimate = value === expectedValue ? "Corrected worksheet mean" : "Superseded worksheet mean";
  const independentText = "The teaching worksheet omits multiple cache levels.";
  const modelText = `${estimate} at 50% hit rate: ${value} normalized cost units.`;
  const summaryText = modelText + " " + independentText;
  const narration = [
    { id: "narration-mean", text: modelText, claimIds: [modelId], timing: { startFrame: 0, endFrame: 24 } },
    { id: "narration-limits", text: independentText, claimIds: [ownId], timing: { startFrame: 24, endFrame: 48 } },
    { id: "narration-summary", text: summaryText, claimIds: [modelId, ownId], timing: { startFrame: 48, endFrame: 72 } },
  ];
  return {
    schemaVersion: "1.0.0",
    episode: { id: "p3-2-d-local-teaching-correction", title: "Synthetic worksheet correction", language: "en",
      audience: "Offline teaching fixture", durationFrames: 72, fps: 24, outputProfile: { width: 640, height: 360 } },
    sources: [model, independent].map(({ sourceId, version, file }) => ({
      id: sourceId, title: `Synthetic teaching source (${version})`, publisher: "Offline acceptance fixture",
      url: `https://example.invalid/p3-2-d/${file}`, retrievedAt: timestamp,
    })),
    claims: [
      { id: modelId, statement: modelText, sourceIds: [modelSourceId], confidence: "medium", value, unit, caveats: [...caveats] },
      { id: ownId, statement: independentText, sourceIds: [ownSourceId], confidence: "medium",
        caveats: ["Description of the fixture model, not a generalization to real caches."] },
    ],
    narration,
    shots: narration.map(row => ({
      id: row.id.replace("narration", "shot"), sceneType: "synthetic-teaching-update", durationFrames: 24,
      narrationIds: [row.id], sceneIntent: { summary: row.text }, transition: "cut",
    })),
    captions: narration.map(row => ({
      id: row.id.replace("narration", "caption"), narrationId: row.id, text: row.text, ...row.timing,
    })),
    assets: [],
    audioCues: [],
  };
}
function material(episode: EpisodePackage, captures: Capture[], sourceBytes: ReadonlyMap<string, Uint8Array>) {
  const binding = { id: episode.episode.id, contentHash: hashEditorialEpisode(episode) };
  const evidence: EditorialEvidencePackage = {
    schemaVersion: "1.0.0", episode: { ...binding },
    sources: captures.map(({ capture }) => ({ ...capture })),
    citations: captures.map(row => ({ id: row.citationId, sourceId: row.sourceId, locator: { ...row.locator } })),
    claims: [
      { claimId: modelId, kind: "factual", citationIds: [modelCitation], review: pending },
      { claimId: ownId, kind: "factual", citationIds: [independentCitation], review: pending },
    ],
  };
  const review: ClaimReviewPackage = {
    schemaVersion: "1.0.0", episode: { ...binding },
    claims: [
      { claimId: modelId, kind: "factual", scope, citations: [{ citationId: modelCitation, relation: "supports" }], review: pending },
      { claimId: ownId, kind: "factual", scope: "Limited to the independent teaching scope statement.",
        citations: [{ citationId: independentCitation, relation: "supports" }], review: pending },
    ],
  };
  return { episode, evidence, sourceBytes, review } satisfies ClaimReviewRevisionInput;
}
type Revision = ReturnType<typeof material>;
const publicShape = ({ bindingHash, review, dependents }: ClaimReviewTrace) => ({
  bindingHash, reviewStatus: review.status, dependents,
});
function decisionFingerprint(decision: EditorialClaimReview) {
  assert.equal(decision.status, "approved");
  return { reviewedAt: decision.reviewedAt, bindingHash: decision.bindingHash,
    sha256: fingerprint(Buffer.from(serialize(decision))).sha256 };
}
const bytesAsFingerprints = (side: Revision) => [...side.sourceBytes].map(([id, bytes]) => ({ id, ...fingerprint(bytes) }));

await mkdir(destination, { recursive: true });
await rm(join(destination, "evidence.json"), { force: true });
const root = await mkdtemp(join(tmpdir(), "sciencemotion-claim-update-"));
const originalFetch = globalThis.fetch;
let phase = "setup", fetchAttempts = 0;
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };

try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[a-f0-9]{40}$/);
  globalThis.fetch = async () => { fetchAttempts++; throw new Error("Unexpected fetch during offline claim update"); };
  const { compareClaimReviewRevisions, hashClaimReviewBinding, verifyClaimReview } = await import("../src/platform/claim-review");

  phase = "retain-original-and-corrected-material";
  const storePath = join(root, "artifacts");
  const store = new FileSystemArtifactStore(storePath);
  const files: Capture[] = [];
  for (const doc of docs) {
    const fixturePath = join(fixture, doc.file), bytes = await readFile(fixturePath);
    const { sha256, byteLength } = fingerprint(bytes);
    const artifactId = `sha256:${sha256}` as const;
    const saved = await store.put({ bytes, kind: "document", mediaType: "text/markdown" });
    assert.deepEqual([saved.id, saved.contentHash, saved.sizeBytes], [artifactId, sha256, byteLength]);
    const quote = decode(bytes).split("\n").slice(doc.start - 1, doc.end).join("\n");
    files.push({ ...doc, fixturePath, bytes, capture: { sourceId: doc.sourceId, artifactId, byteLength, mediaType: "text/markdown" },
      locator: { kind: "utf8-lines", startLine: doc.start, endLine: doc.end, quote } });
  }
  const [original, corrected, independent] = files;
  const originalText = decode(original.bytes), correctedText = decode(corrected.bytes);
  assert.match(originalText, /printed an average cost of 7/);
  assert.match(correctedText, /1 \+ \(1 - 0\.50\) \* 10 = 6 normalized cost units/);
  const commonInputs = "Lookup cost is 1 normalized cost unit. A miss adds 10 units. The hit rate is 50%.";
  assert.ok(originalText.includes(commonInputs) && correctedText.includes(commonInputs));
  assert.notEqual(original.capture.artifactId, corrected.capture.artifactId);
  assert.equal(expectedValue, 6);
  const retention = new FileSystemArtifactStore(storePath);
  async function retained(captures: Capture[]) {
    const map = new Map<string, Uint8Array>();
    for (const row of captures) {
      const bytes = await retention.read(row.capture.artifactId);
      assert.ok(bytes && Buffer.from(bytes).equals(row.bytes));
      map.set(row.capture.artifactId, bytes);
    }
    return map;
  }

  phase = "verify-two-independent-revisions";
  const oldFiles = [original, independent], newFiles = [corrected, independent];
  const old = material(asEpisode(original, independent, 7), oldFiles, await retained(oldFiles));
  const fresh = material(asEpisode(corrected, independent, expectedValue), newFiles, await retained(newFiles));
  for (const side of [old, fresh]) {
    // Keep the legacy Episode semantic validator in the loop without modifying any prior fixture.
    const path = join(root, side === old ? "episode-before.json" : "episode-after.json");
    await writeFile(path, serialize(side.episode));
    const validated = execFileSync(process.execPath, ["scripts/validate-episode.mjs", path], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 64 * 1024,
    });
    assert.match(validated, /Schema and cross-reference validation passed/);
  }
  function verify(side: Revision) { return verifyClaimReview(side.episode, side.evidence, side.sourceBytes, side.review); }
  function approve(side: Revision, index: number) {
    const item = side.review.claims[index];
    item.review = { status: "approved", reviewerId: "fixture-revision-reviewer", reviewedAt: timestamp,
      note: "Synthetic historical fixture decision, not a scientific or publication approval.",
      bindingHash: hashClaimReviewBinding(side.episode, side.evidence, item) };
  }
  approve(old, 0);
  approve(old, 1);
  fresh.review.claims[1].review = structuredClone(old.review.claims[1].review);
  const oldTrace = verify(old), newTrace = verify(fresh);
  const oldBase = verifyEditorialEvidence(old.episode, old.evidence, old.sourceBytes);
  const newBase = verifyEditorialEvidence(fresh.episode, fresh.evidence, fresh.sourceBytes);
  const summaries = { before: oldTrace.summary, after: newTrace.summary };
  const supported = { supported: 2, unconfirmed: 0, conflicting: 0, illustrative: 0 };
  assert.deepEqual(summaries, { before: { evidence: supported, reviews: { pending: 0, approved: 2, rejected: 0 } },
    after: { evidence: supported, reviews: { pending: 1, approved: 1, rejected: 0 } } });
  const [oldModel, oldIndependent] = oldTrace.claims, [correctedModel, newIndependent] = newTrace.claims;
  assert.equal(oldModel.kind, "factual");
  assert.equal(correctedModel.kind, "factual");
  assert.deepEqual([oldModel.value, oldModel.unit, oldModel.scope, oldModel.caveats], [7, unit, scope, caveats]);
  assert.deepEqual([correctedModel.value, correctedModel.unit, correctedModel.scope, correctedModel.caveats], [expectedValue, unit, scope, caveats]);
  assert.notEqual(oldModel.bindingHash, correctedModel.bindingHash);
  assert.deepEqual(oldIndependent, newIndependent);
  assert.deepEqual(old.review.claims[1].review, fresh.review.claims[1].review);
  assert.deepEqual(old.episode.claims[1], fresh.episode.claims[1]);
  assert.deepEqual(old.episode.sources[1], fresh.episode.sources[1]);
  assert.deepEqual(old.episode.narration[1], fresh.episode.narration[1]);
  assert.deepEqual(old.episode.shots[1], fresh.episode.shots[1]);
  assert.deepEqual(old.episode.captions[1], fresh.episode.captions[1]);

  const protectedInputs = [old, fresh].map(({ episode, evidence, review, ...rest }) => serialize({
    episode, evidence, review, sourceBytes: bytesAsFingerprints({ episode, evidence, review, ...rest }),
  }));

  phase = "exact-correction-impact";
  const comparison = compareClaimReviewRevisions(old, fresh);
  assert.deepEqual(compareClaimReviewRevisions(old, fresh), comparison);
  assert.equal(comparison.schemaVersion, "1.0.0");
  assert.deepEqual([comparison.episodeId, comparison.beforeContentHash, comparison.afterContentHash],
    [old.episode.episode.id, old.evidence.episode.contentHash, fresh.evidence.episode.contentHash]);
  assert.notEqual(comparison.beforeContentHash, comparison.afterContentHash);
  assert.equal(comparison.changedSources.length, 1);
  const sourceChange = comparison.changedSources[0];
  assert.deepEqual([sourceChange.sourceId, sourceChange.change], [modelSourceId, "changed"]);
  assert.ok(sourceChange.before && sourceChange.after);
  assert.match(sourceChange.before.metadataHash, /^[a-f0-9]{64}$/);
  assert.match(sourceChange.after.metadataHash, /^[a-f0-9]{64}$/);
  assert.notEqual(sourceChange.before.metadataHash, sourceChange.after.metadataHash);
  assert.deepEqual(sourceChange.before.capture, original.capture);
  assert.deepEqual(sourceChange.after.capture, corrected.capture);
  const affected = { narrationIds: ["narration-mean", "narration-summary"], shotIds: ["shot-mean", "shot-summary"],
    captionIds: ["caption-mean", "caption-summary"] };
  assert.deepEqual(oldModel.dependents, affected);
  assert.deepEqual(correctedModel.dependents, affected);
  assert.deepEqual(comparison.affectedClaims, [{ claimId: modelId, change: "binding-changed",
    before: publicShape(oldModel), after: publicShape(correctedModel), previousDecisionNoLongerApplies: true }]);
  assert.deepEqual(comparison.affectedDependents, affected);
  assert.deepEqual(comparison.retainedApprovalIds, [ownId]);
  assert.deepEqual(newIndependent.dependents, { narrationIds: ["narration-limits", "narration-summary"],
    shotIds: ["shot-limits", "shot-summary"], captionIds: ["caption-limits", "caption-summary"] });

  phase = "fail-closed-comparison";
  const negativeCases: { scenario: string; code: string }[] = [];
  function reject(scenario: string, code: string, prior: ClaimReviewRevisionInput, next: ClaimReviewRevisionInput) {
    assert.throws(() => compareClaimReviewRevisions(prior, next), { code });
    negativeCases.push({ scenario, code });
  }
  function missing(side: Revision, capture: Capture) {
    const sourceBytes = new Map(side.sourceBytes);
    assert.equal(sourceBytes.delete(capture.capture.artifactId), true);
    return { ...side, sourceBytes };
  }
  reject("missing-original-capture", "EDITORIAL_SOURCE_MISSING", missing(old, original), fresh);
  reject("missing-corrected-capture", "EDITORIAL_SOURCE_MISSING", old, missing(fresh, corrected));

  const stale = structuredClone(fresh.review);
  stale.claims[0].review = structuredClone(old.review.claims[0].review);
  reject("apply-original-approval-after-correction", "CLAIM_REVIEW_STALE", old, { ...fresh, review: stale });

  // Keep the original claim statement and value intact so this rejection isolates source identity and capture.
  const sourceOnlyEpisode = structuredClone(old.episode);
  sourceOnlyEpisode.sources[0] = structuredClone(fresh.episode.sources[0]);
  const sourceOnly = material(sourceOnlyEpisode, newFiles, fresh.sourceBytes);
  sourceOnly.review.claims[0].review = structuredClone(old.review.claims[0].review);
  assert.deepEqual(sourceOnly.episode.claims, old.episode.claims);
  assert.notEqual(hashClaimReviewBinding(sourceOnly.episode, sourceOnly.evidence, sourceOnly.review.claims[0]), oldModel.bindingHash);
  reject("reuse-decision-after-source-only-correction", "CLAIM_REVIEW_STALE", old, sourceOnly);

  const unsupported = { ...fresh, review: structuredClone(fresh.review) };
  const unsupportedClaim = unsupported.review.claims[0];
  assert.equal(unsupportedClaim.kind, "factual");
  unsupportedClaim.citations[0].relation = "context";
  assert.equal(verify(unsupported).claims[0].evidenceState, "unconfirmed");
  approve(unsupported, 0);
  assert.equal(unsupportedClaim.review.status, "approved");
  assert.equal(unsupportedClaim.review.bindingHash, hashClaimReviewBinding(unsupported.episode, unsupported.evidence, unsupportedClaim));
  reject("approve-context-only-with-current-binding", "CLAIM_REVIEW_APPROVAL_INVALID", old, unsupported);

  const tampered = new Map(fresh.sourceBytes);
  const changedBytes = new Uint8Array(tampered.get(corrected.capture.artifactId)!);
  changedBytes[0] ^= 1;
  tampered.set(corrected.capture.artifactId, changedBytes);
  reject("tampered-corrected-capture", "EDITORIAL_SOURCE_MISMATCH", old, { ...fresh, sourceBytes: tampered });

  phase = "retention-and-evidence";
  for (const [index, side] of [old, fresh].entries()) {
    assert.equal(serialize({ episode: side.episode, evidence: side.evidence, review: side.review, sourceBytes: bytesAsFingerprints(side) }),
      protectedInputs[index]);
    assert.deepEqual(verify(side), index === 0 ? oldTrace : newTrace);
    assert.deepEqual(verifyEditorialEvidence(side.episode, side.evidence, side.sourceBytes), index === 0 ? oldBase : newBase);
  }
  for (const row of files) assert.deepEqual(await readFile(row.fixturePath), row.bytes);
  const reopened = await retained(files);
  assert.equal(reopened.size, 3);
  assert.equal((await retention.list()).length, 3);
  assert.equal(fetchAttempts, 0);

  const evidence = {
    schemaVersion: "1.0.0", status: "passed", checkout, mode: "synthetic-local-teaching-correction",
    correction: { beforeValue: oldModel.value, afterValue: correctedModel.value, unit, scope, caveats, inputs: formula },
    captures: files.map(({ fixturePath, version, capture, locator }) => {
      assert.equal(locator.kind, "utf8-lines");
      return { fixturePath, version, ...capture, locator: { kind: locator.kind, startLine: locator.startLine, endLine: locator.endLine,
        ...fingerprint(Buffer.from(locator.quote)) } };
    }),
    summaries,
    comparison: {
      schemaVersion: comparison.schemaVersion, episodeId: comparison.episodeId, beforeContentHash: comparison.beforeContentHash,
      afterContentHash: comparison.afterContentHash, changedSources: comparison.changedSources, affectedClaims: comparison.affectedClaims,
      affectedDependents: comparison.affectedDependents, retainedApprovalIds: comparison.retainedApprovalIds,
    },
    retainedApproval: { claimId: ownId, before: decisionFingerprint(oldIndependent.review), after: decisionFingerprint(newIndependent.review),
      dependents: newIndependent.dependents },
    negativeCases, fetchAttempts,
    checks: { bothEpisodeRevisionsValidated: true, oldEvidenceStillVerifies: true, retainedBytesUnchanged: true,
      callerInputsUnchanged: true, comparisonDeterministic: true, affectedDecisionResetToPending: true },
  };
  const archive = serialize(evidence);
  for (const forbidden of ["old worksheet printed an average cost", "corrected mean cost is", "fixture-revision-reviewer"])
    assert.equal(archive.includes(forbidden), false);
  Object.assign(report, evidence);
  console.log("Verified one offline source correction, exact affected claims and dependencies, and preservation of the independent approval.");
} catch {
  Object.assign(report, { status: "failed", phase });
  throw new Error("Claim review update acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  try { await writeFile(join(destination, "evidence.json"), serialize(report)); }
  finally { await rm(root, { recursive: true, force: true }); }
}
