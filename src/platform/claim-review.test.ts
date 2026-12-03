import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ClaimReviewPackage } from "../contracts/claim-review";
import type { EditorialClaimReview, EditorialEvidencePackage, EditorialSourceCapture } from "../contracts/editorial-evidence";
import type { EpisodePackage } from "../contracts/episode";
import { hashClaimReviewBinding, verifyClaimReview } from "./claim-review";
import { hashEditorialClaimBinding, hashEditorialEpisode } from "./editorial-evidence";

const when = "2026-12-03T00:00:00.000Z";
const statement = "The sample mean was 11 ns.";
const scope = "Only the recorded warm-cache sample and its stated measurement conditions";
const disclosure = "An illustration, not a measured comparison.";
const note = "Preserve all stated conditions and caveats.";
const pending = (): EditorialClaimReview => ({ status: "pending" });

function capture(sourceId: string, data: string, mediaType: EditorialSourceCapture["mediaType"]) {
  const bytes = Buffer.from(data, "utf8");
  const record: EditorialSourceCapture = {
    sourceId, artifactId: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, byteLength: bytes.length, mediaType,
  };
  return { bytes, record };
}

function fixture() {
  const method = capture("method", "测量声明在此。\r\nWarm cache, 16 requests.\r\n", "text/markdown");
  const trace = capture("trace", '{"timing":{"mean":11,"alternative":19}}', "application/json");
  const sources = [method, trace];
  const episode: EpisodePackage = {
    schemaVersion: "1.0.0",
    episode: { id: "claim-review-unit", title: "Scoped source evidence fixture", language: "en", audience: "general",
      durationFrames: 24, fps: 24, outputProfile: { width: 640, height: 360 } },
    sources: sources.map(({ record }) => ({ id: record.sourceId, title: record.sourceId, publisher: "Fixture",
      url: `https://example.invalid/${record.sourceId}`, retrievedAt: when })),
    claims: [
      { id: "measured", statement, sourceIds: ["method", "trace"], confidence: "medium",
        caveats: ["Warm cache only", "No cross-device comparison"], value: 11, unit: "ns" },
      { id: "contextual", statement: "An unconfirmed statement.", sourceIds: ["method", "trace"], confidence: "low", caveats: [] },
      { id: "disputed", statement: "Both datasets agreed.", sourceIds: ["method", "trace"], confidence: "high", caveats: [] },
      { id: "illustration", statement: "Imagine a larger sample.", sourceIds: [], confidence: "illustrative",
        caveats: ["Assumed, not observed"] },
    ],
    narration: [
      { id: "n-first", text: "First narration", claimIds: ["measured", "contextual"], timing: { startFrame: 0, endFrame: 8 } },
      { id: "n-mixed", text: "Second narration", claimIds: ["measured", "disputed", "illustration"], timing: { startFrame: 8, endFrame: 16 } },
      { id: "n-else", text: statement, claimIds: [], timing: { startFrame: 16, endFrame: 24 } },
    ],
    shots: [
      { id: "s-both", sceneType: "placeholder", durationFrames: 12, narrationIds: ["n-first", "n-mixed"],
        sceneIntent: { summary: "Two linked narrations, one shot" }, transition: "cut" },
      { id: "s-mixed", sceneType: "placeholder", durationFrames: 4, narrationIds: ["n-mixed"],
        sceneIntent: { summary: "Linked to the second narration" }, transition: "cut" },
      { id: "s-else", sceneType: "placeholder", durationFrames: 8, narrationIds: ["n-else"],
        sceneIntent: { summary: statement }, transition: "cut" },
    ],
    captions: [{ id: "c-first", narrationId: "n-first", text: "First caption" },
      { id: "c-mixed", narrationId: "n-mixed", text: "Second caption" },
      { id: "c-else", narrationId: "n-else", text: statement }],
    assets: [], audioCues: [],
  };
  const binding = { id: episode.episode.id, contentHash: hashEditorialEpisode(episode) };
  const evidence: EditorialEvidencePackage = {
    schemaVersion: "1.0.0",
    episode: { ...binding },
    sources: sources.map(({ record }) => record),
    citations: [
      { id: "cite-method", sourceId: "method", locator: { kind: "utf8-lines", startLine: 2, endLine: 2, quote: "Warm cache, 16 requests." } },
      { id: "cite-context", sourceId: "method", locator: { kind: "utf8-lines", startLine: 1, endLine: 1, quote: "测量声明在此。" } },
      { id: "cite-trace", sourceId: "trace", locator: { kind: "json-pointer", pointer: "/timing/mean", expected: 11 } },
      { id: "cite-alternative", sourceId: "trace", locator: { kind: "json-pointer", pointer: "/timing/alternative", expected: 19 } },
    ],
    claims: [
      { claimId: "measured", kind: "factual", citationIds: ["cite-method", "cite-context", "cite-trace"], review: pending() },
      { claimId: "contextual", kind: "factual", citationIds: ["cite-method", "cite-trace"], review: pending() },
      { claimId: "disputed", kind: "factual", citationIds: ["cite-method", "cite-trace", "cite-alternative"], review: pending() },
      { claimId: "illustration", kind: "illustrative", citationIds: [], disclosure, review: pending() },
    ],
  };
  // The upstream review approved citation coverage, not the new interpretation of those citations.
  evidence.claims[1].review = { status: "approved", reviewerId: "earlier-reviewer", reviewedAt: when, note,
    bindingHash: hashEditorialClaimBinding(episode, evidence, "contextual") };
  const review: ClaimReviewPackage = {
    schemaVersion: "1.0.0",
    episode: { ...binding },
    claims: [
      { claimId: "measured", kind: "factual", scope, citations: [
        { citationId: "cite-method", relation: "supports" }, { citationId: "cite-context", relation: "context" },
        { citationId: "cite-trace", relation: "supports" },
      ], review: pending() },
      { claimId: "contextual", kind: "factual", scope, citations: [
        { citationId: "cite-method", relation: "supports" }, { citationId: "cite-trace", relation: "context" },
      ], review: pending() },
      { claimId: "disputed", kind: "factual", scope, citations: [
        { citationId: "cite-method", relation: "supports" }, { citationId: "cite-trace", relation: "supports" },
        { citationId: "cite-alternative", relation: "contradicts" },
      ], review: pending() },
      { claimId: "illustration", kind: "illustrative", review: pending() },
    ],
  };
  const bytes = new Map<string, Uint8Array>(sources.map(item => [item.record.artifactId, item.bytes]));
  return { episode, evidence, bytes, review };
}

type Fixture = ReturnType<typeof fixture>;
const verify = ({ episode, evidence, bytes, review }: Fixture) => verifyClaimReview(episode, evidence, bytes, review);
const reject = (f: Fixture, code: string) => assert.throws(() => verify(f), { code });
function rebind(f: Fixture) {
  f.evidence.episode.contentHash = f.review.episode.contentHash = hashEditorialEpisode(f.episode);
}
function reviewed(f: Fixture, claimId: string) {
  const item = f.review.claims.find(row => row.claimId === claimId);
  assert.ok(item);
  return item;
}
function factual(f: Fixture, claimId: string) {
  const item = reviewed(f, claimId);
  if (item.kind !== "factual") return assert.fail("Expected a factual fixture claim");
  return item;
}
function record(f: Fixture, claimId: string, status: "approved" | "rejected" = "approved") {
  const item = reviewed(f, claimId);
  item.review = { status, reviewerId: "reviewer-local", reviewedAt: when, bindingHash: hashClaimReviewBinding(f.episode, f.evidence, item), note };
  return item.review;
}
const sorted = (ids: readonly string[]) => [...ids].sort();

test("claim review preserves meaning, keeps decisions separate, and follows only explicit downstream links", () => {
  const f = fixture();
  const decision = record(f, "measured");
  record(f, "disputed", "rejected");
  const before = structuredClone({ episode: f.episode, evidence: f.evidence, review: f.review });
  const result = verify(f);
  assert.equal(result.schemaVersion, "1.0.0");
  assert.deepEqual(result.episode, f.review.episode);
  assert.deepEqual(result.summary, { evidence: { supported: 1, unconfirmed: 1, conflicting: 1, illustrative: 1 },
    reviews: { pending: 2, approved: 1, rejected: 1 } });
  const byId = new Map(result.claims.map(row => [row.claimId, row]));
  const measured = byId.get("measured");
  if (measured?.kind !== "factual") return assert.fail("Measured claim lost its factual classification");
  const { confidence, caveats, value, unit } = f.episode.claims[0];
  assert.equal(measured.statement, statement);
  assert.deepEqual([measured.confidence, measured.caveats, measured.value, measured.unit, measured.scope],
    [confidence, caveats, value, unit, scope]);
  assert.equal(measured.evidenceState, "supported");
  assert.equal(measured.bindingHash, decision.bindingHash);
  assert.deepEqual(measured.review, decision);
  const trace = measured.citations.find(row => row.citationId === "cite-trace")!;
  assert.equal(trace.sourceId, "trace");
  assert.equal(trace.relation, "supports");
  assert.deepEqual(trace.capture, f.evidence.sources[1]);
  assert.deepEqual(trace.locator, f.evidence.citations[2].locator);
  assert.deepEqual(sorted(measured.dependents.narrationIds), ["n-first", "n-mixed"]);
  assert.deepEqual(sorted(measured.dependents.shotIds), ["s-both", "s-mixed"]);
  assert.deepEqual(sorted(measured.dependents.captionIds), ["c-first", "c-mixed"]);
  assert.equal(byId.get("contextual")?.evidenceState, "unconfirmed");
  assert.deepEqual(byId.get("contextual")?.review, pending(), "Do not inherit upstream approval");
  assert.equal(byId.get("disputed")?.evidenceState, "conflicting", "A contradiction is visible even with complete support coverage");
  assert.equal(byId.get("disputed")?.review.status, "rejected");
  const illustrative = byId.get("illustration");
  if (illustrative?.kind !== "illustrative") return assert.fail("Example lost its illustrative classification");
  assert.equal(illustrative.evidenceState, "illustrative");
  assert.equal(illustrative.disclosure, disclosure);
  assert.deepEqual(illustrative.citations, []);
  assert.deepEqual(illustrative.dependents,
    { narrationIds: ["n-mixed"], shotIds: ["s-both", "s-mixed"], captionIds: ["c-mixed"] });
  assert.deepEqual({ episode: f.episode, evidence: f.evidence, review: f.review }, before);
});

test("approval for a fact requires at least one support on every declared source and no contradictory citation", () => {
  for (const id of ["contextual", "disputed"]) {
    const f = fixture();
    record(f, id);
    reject(f, "CLAIM_REVIEW_APPROVAL_INVALID");
  }
  const noSources = fixture();
  noSources.episode.claims[1].sourceIds = [];
  noSources.evidence.claims[1].citationIds = [];
  noSources.evidence.claims[1].review = pending();
  factual(noSources, "contextual").citations = [];
  rebind(noSources);
  record(noSources, "contextual");
  reject(noSources, "CLAIM_REVIEW_APPROVAL_INVALID");
});

test("classification, completeness, duplicate assessment and unlinked citation errors stay distinct", () => {
  const misclassified = fixture();
  misclassified.review.claims[3] = { claimId: "illustration", kind: "factual", scope, citations: [], review: pending() };
  reject(misclassified, "CLAIM_REVIEW_CLASSIFICATION_MISMATCH");

  const invalid: Array<(f: Fixture) => void> = [
    f => { f.review.claims.pop(); },
    f => { f.review.claims[3].claimId = "missing-claim"; },
    f => { f.review.claims[3].claimId = f.review.claims[0].claimId; },
    f => { factual(f, "measured").citations.pop(); },
    f => { factual(f, "contextual").citations[1].citationId = "cite-alternative"; },
    f => { factual(f, "contextual").citations.push({ citationId: "cite-method", relation: "contradicts" }); },
  ];
  for (const change of invalid) {
    const f = fixture();
    change(f);
    reject(f, "CLAIM_REVIEW_REFERENCE_INVALID");
  }

  const f = fixture();
  for (const bad of [null, { ...f.review, extra: true }, { ...f.review, schemaVersion: "1.1.0" },
    { ...f.review, claims: [{ ...f.review.claims[0], scope: " \t " }, ...f.review.claims.slice(1)] }]) {
    assert.throws(() => verifyClaimReview(f.episode, f.evidence, f.bytes, bad), { code: "CLAIM_REVIEW_SCHEMA_INVALID" });
  }
  f.review.episode.id = "wrong-episode";
  reject(f, "CLAIM_REVIEW_EPISODE_MISMATCH");
});

test("the graph rejects dangling claim, narration, shot and caption identities without relying on text", () => {
  const invalid: Array<(episode: EpisodePackage) => void> = [
    episode => { episode.narration[0].claimIds.push("absent-claim"); },
    episode => { episode.shots[0].narrationIds.push("absent-narration"); },
    episode => { episode.captions[0].narrationId = "absent-narration"; },
    episode => { episode.narration[2].id = episode.narration[1].id; },
    episode => { episode.shots[2].id = episode.shots[1].id; },
    episode => { episode.captions[2].id = episode.captions[1].id; },
  ];
  for (const change of invalid) {
    const f = fixture();
    change(f.episode);
    rebind(f);
    reject(f, "CLAIM_REVIEW_REFERENCE_INVALID");
  }
});

test("the decision fingerprint binds scope and relations, independent of decision details or dependent wording", () => {
  const f = fixture(), item = factual(f, "measured");
  const decision = record(f, "measured");
  const hash = decision.bindingHash;
  item.citations.reverse();
  decision.note = "Rephrased reviewer note";
  f.evidence.sources.reverse();
  f.evidence.citations.reverse();
  f.evidence.claims.reverse();
  f.episode.claims[0].sourceIds.reverse();
  f.episode.narration[0].text = "Edited wording, same claim link";
  f.episode.shots[0].sceneIntent.summary = "Edited shot notes";
  f.episode.captions[0].text = "Edited caption text";
  rebind(f);
  assert.equal(hashClaimReviewBinding(f.episode, f.evidence, item), hash);
  assert.equal(verify(f).claims.find(row => row.claimId === "measured")?.review.status, "approved");

  item.scope += ". Include an extra benchmark.";
  assert.notEqual(hashClaimReviewBinding(f.episode, f.evidence, item), hash);
  reject(f, "CLAIM_REVIEW_STALE");
  item.scope = scope;
  item.citations.find(citation => citation.citationId === "cite-context")!.relation = "supports";
  assert.notEqual(hashClaimReviewBinding(f.episode, f.evidence, item), hash);
  reject(f, "CLAIM_REVIEW_STALE");
});

test("decisions need a real UTC timestamp and original evidence is still verified against exact source bytes", () => {
  const invalidDecision = fixture();
  record(invalidDecision, "measured").reviewedAt = "2026-02-30T01:02:03.000Z";
  reject(invalidDecision, "CLAIM_REVIEW_DECISION_INVALID");

  const missing = fixture();
  missing.bytes.delete(missing.evidence.sources[0].artifactId);
  reject(missing, "EDITORIAL_SOURCE_MISSING");
  const tampered = fixture();
  const id = tampered.evidence.sources[0].artifactId;
  const bytes = Buffer.from(tampered.bytes.get(id)!);
  bytes[0] ^= 1;
  tampered.bytes.set(id, bytes);
  reject(tampered, "EDITORIAL_SOURCE_MISMATCH");

  const badQuote = fixture();
  badQuote.evidence.citations[0].locator = { kind: "utf8-lines", startLine: 2, endLine: 2, quote: "Wrong quote" };
  reject(badQuote, "EDITORIAL_LOCATOR_MISMATCH");
});

test("untrusted review and evidence accessors are rejected before invoking supplied code", () => {
  let invoked = 0;
  const reviewAccessor = fixture();
  Object.defineProperty(factual(reviewAccessor, "measured"), "scope", {
    enumerable: true, get() { invoked++; return scope; },
  });
  reject(reviewAccessor, "CLAIM_REVIEW_SCHEMA_INVALID");
  const evidenceAccessor = fixture(), capture = evidenceAccessor.evidence.sources[0];
  const artifactId = capture.artifactId;
  Object.defineProperty(capture, "artifactId", {
    enumerable: true, get() { invoked++; return artifactId; },
  });
  reject(evidenceAccessor, "EDITORIAL_SCHEMA_INVALID");
  assert.equal(invoked, 0);
});
