import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ClaimReviewDependents, ClaimReviewPackage } from "../contracts/claim-review";
import type { EditorialEvidencePackage, EditorialSourceCapture } from "../contracts/editorial-evidence";
import type { EpisodePackage } from "../contracts/episode";
import { compareClaimReviewRevisions, hashClaimReviewBinding } from "./claim-review";
import { hashEditorialEpisode } from "./editorial-evidence";

const time = "2026-12-03T00:00:00.000Z";
const quote = "The observed mean was 11 ns.";
const sourceText = quote + "\nStudy notes.\n";
const empty = (): ClaimReviewDependents => ({ narrationIds: [], shotIds: [], captionIds: [] });

interface Revision {
  episode: EpisodePackage;
  evidence: EditorialEvidencePackage;
  sourceBytes: Map<string, Uint8Array>;
  review: ClaimReviewPackage;
}

const ids = (suffix: string) => ({
  source: "source-" + suffix, claim: "claim-" + suffix, citation: "cite-" + suffix,
  narration: "n-" + suffix, shot: "s-" + suffix, caption: "c-" + suffix,
});

function addCapture(f: Revision, sourceId: string, text: string) {
  const bytes = Buffer.from(text, "utf8");
  const capture: EditorialSourceCapture = { sourceId,
    artifactId: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, byteLength: bytes.length, mediaType: "text/plain" };
  f.evidence.sources.push(capture);
  f.sourceBytes.set(capture.artifactId, bytes);
  return capture;
}

function entry(f: Revision, suffix: string) {
  const row = f.review.claims.find(item => item.claimId === ids(suffix).claim);
  assert.ok(row);
  return row;
}

function approve(f: Revision, suffix: string) {
  const row = entry(f, suffix);
  row.review = { status: "approved", reviewerId: "editor", reviewedAt: time,
    bindingHash: hashClaimReviewBinding(f.episode, f.evidence, row), note: "Only approve the measured context." };
  return row.review;
}

function addFact(f: Revision, suffix: string, captured = true) {
  const { episode, evidence, review } = f, id = ids(suffix);
  episode.sources.push({ id: id.source, title: "Study " + suffix, publisher: "Fixture",
    url: "https://example.invalid/" + suffix, retrievedAt: time });
  episode.claims.push({ id: id.claim, statement: quote, sourceIds: [id.source], confidence: "medium",
    caveats: ["Only valid in the recorded environment"], value: 11, unit: "ns" });
  episode.narration.push({ id: id.narration, text: quote, claimIds: [id.claim], timing: { startFrame: 0, endFrame: 24 } });
  episode.shots.push({ id: id.shot, sceneType: "placeholder", durationFrames: 24, narrationIds: [id.narration],
    sceneIntent: { summary: "Show cited samples" }, transition: "cut" });
  episode.captions.push({ id: id.caption, narrationId: id.narration, text: quote });
  if (captured) {
    addCapture(f, id.source, sourceText + suffix + "\n");
    evidence.citations.push({ id: id.citation, sourceId: id.source, locator: { kind: "utf8-lines", startLine: 1, endLine: 1, quote } });
  }
  evidence.claims.push({ claimId: id.claim, kind: "factual", citationIds: captured ? [id.citation] : [], review: { status: "pending" } });
  review.claims.push({ claimId: id.claim, kind: "factual", scope: "The pinned study only",
    citations: captured ? [{ citationId: id.citation, relation: "supports" }] : [], review: { status: "pending" } });
}

function rebind(f: Revision) {
  const binding = { id: f.episode.episode.id, contentHash: hashEditorialEpisode(f.episode) };
  f.evidence.episode = { ...binding };
  f.review.episode = { ...binding };
}

function fixture(suffixes = ["z", "m"], captured = true): Revision {
  const episode: EpisodePackage = {
    schemaVersion: "1.0.0",
    episode: { id: "claim-update-unit", title: "Evidence update fixture", language: "en", audience: "General",
      durationFrames: 24, fps: 24, outputProfile: { width: 640, height: 360 } },
    sources: [], claims: [], narration: [], shots: [], captions: [], assets: [], audioCues: [],
  };
  const f: Revision = { episode,
    evidence: { schemaVersion: "1.0.0", episode: { id: "", contentHash: "" }, sources: [], citations: [], claims: [] },
    review: { schemaVersion: "1.0.0", episode: { id: "", contentHash: "" }, claims: [] },
    sourceBytes: new Map() };
  for (const suffix of suffixes) addFact(f, suffix, captured);
  rebind(f);
  if (captured) for (const suffix of suffixes) approve(f, suffix);
  return f;
}

function correctedCapture(f: Revision, suffix: string) {
  const id = ids(suffix);
  const at = f.evidence.sources.findIndex(capture => capture.sourceId === id.source);
  const [old] = f.evidence.sources.splice(at, 1);
  f.sourceBytes.delete(old.artifactId);
  return addCapture(f, id.source, sourceText + "Corrected source footer, same citation locator and quote.\n");
}

function dependents(...suffixes: string[]): ClaimReviewDependents {
  const rows = suffixes.map(ids);
  return { narrationIds: rows.map(id => id.narration).sort(), shotIds: rows.map(id => id.shot).sort(),
    captionIds: rows.map(id => id.caption).sort() };
}

test("a source-byte correction alone is reported even when the Episode content hash is unchanged", () => {
  const before = fixture(), after = structuredClone(before);
  const originalApproval = structuredClone(entry(before, "m").review);
  const originalCapture = before.evidence.sources.find(item => item.sourceId === ids("z").source);
  const replacement = correctedCapture(after, "z");
  entry(after, "z").review = { status: "pending" };
  const report = compareClaimReviewRevisions(before, after);

  assert.equal(report.schemaVersion, "1.0.0");
  assert.equal(report.episodeId, before.episode.episode.id);
  assert.equal(report.beforeContentHash, before.review.episode.contentHash);
  assert.equal(report.afterContentHash, report.beforeContentHash);
  assert.equal(report.changedSources.length, 1);
  const source = report.changedSources[0];
  assert.deepEqual([source.sourceId, source.change, source.before?.capture, source.after?.capture],
    [ids("z").source, "changed", originalCapture, replacement]);
  assert.match(source.before?.metadataHash ?? "", /^[a-f0-9]{64}$/);
  assert.equal(source.before?.metadataHash, source.after?.metadataHash);
  assert.equal(report.affectedClaims.length, 1);
  const claim = report.affectedClaims[0];
  assert.deepEqual([claim.claimId, claim.change, claim.previousDecisionNoLongerApplies],
    [ids("z").claim, "binding-changed", true]);
  assert.deepEqual([claim.before?.reviewStatus, claim.after?.reviewStatus], ["approved", "pending"]);
  assert.notEqual(claim.before?.bindingHash, claim.after?.bindingHash);
  assert.deepEqual(report.affectedDependents, dependents("z"));
  assert.deepEqual(report.retainedApprovalIds, [ids("m").claim]);
  assert.deepEqual(entry(before, "m").review, originalApproval);
  assert.deepEqual(entry(after, "m").review, originalApproval);
  assert.equal(entry(before, "z").review.status, "approved");
  assert.equal(entry(after, "z").review.status, "pending");
});

test("an added or removed claim and source are tracked on the correct side with a union of dependents", () => {
  const before = fixture(["z", "m"]), after = fixture(["m", "a"]);
  const report = compareClaimReviewRevisions(before, after);
  assert.notEqual(report.beforeContentHash, report.afterContentHash);
  assert.deepEqual(report.changedSources.map(row => [row.sourceId, row.change]), [
    [ids("a").source, "added"], [ids("z").source, "removed"],
  ]);
  const [addedSource, removedSource] = report.changedSources;
  assert.equal(addedSource.before, undefined);
  assert.equal(addedSource.after?.capture?.sourceId, ids("a").source);
  assert.equal(removedSource.before?.capture?.sourceId, ids("z").source);
  assert.equal(removedSource.after, undefined);
  assert.deepEqual(report.affectedClaims.map(row => [row.claimId, row.change]), [
    [ids("a").claim, "added"], [ids("z").claim, "removed"],
  ]);
  const [added, removed] = report.affectedClaims;
  assert.equal(added.before, undefined);
  assert.equal(added.after?.reviewStatus, "approved");
  assert.deepEqual(added.after?.dependents, dependents("a"));
  assert.equal(added.previousDecisionNoLongerApplies, false);
  assert.equal(removed.after, undefined);
  assert.equal(removed.before?.reviewStatus, "approved");
  assert.deepEqual(removed.before?.dependents, dependents("z"));
  assert.equal(removed.previousDecisionNoLongerApplies, true);
  assert.deepEqual(report.affectedDependents, dependents("a", "z"));
  assert.deepEqual(report.retainedApprovalIds, [ids("m").claim]);
});

test("attaching a verified capture to previously uncaptured metadata changes only the linked binding", () => {
  const before = fixture(["z"], false), after = structuredClone(before);
  const captured = addCapture(after, ids("z").source, sourceText);
  const report = compareClaimReviewRevisions(before, after);
  assert.equal(report.beforeContentHash, report.afterContentHash);
  assert.equal(report.changedSources.length, 1);
  const source = report.changedSources[0];
  assert.equal(source.change, "changed");
  assert.equal(source.before?.capture, undefined);
  assert.deepEqual(source.after?.capture, captured);
  assert.equal(source.before?.metadataHash, source.after?.metadataHash);
  assert.equal(report.affectedClaims.length, 1);
  const claim = report.affectedClaims[0];
  assert.deepEqual([claim.claimId, claim.change, claim.before?.reviewStatus, claim.after?.reviewStatus, claim.previousDecisionNoLongerApplies],
    [ids("z").claim, "binding-changed", "pending", "pending", false]);
  assert.deepEqual(report.retainedApprovalIds, []);
});

test("dependency-only changes union old and new edges without invalidating a retained approval", () => {
  const before = fixture(), old = ids("z"), changed = ids("y-new"), shared = ids("b-shared");
  // Leave this lexically earlier dependency last in both authored lists.
  before.episode.narration.push({ ...structuredClone(before.episode.narration[0]), id: shared.narration });
  before.episode.shots.push({ ...structuredClone(before.episode.shots[0]), id: shared.shot, narrationIds: [shared.narration] });
  before.episode.captions.push({ ...structuredClone(before.episode.captions[0]), id: shared.caption, narrationId: shared.narration });
  rebind(before);
  const after = structuredClone(before);
  after.episode.narration.find(item => item.id === old.narration)!.id = changed.narration;
  const shot = after.episode.shots.find(item => item.id === old.shot)!;
  shot.id = changed.shot;
  shot.narrationIds = [changed.narration];
  const caption = after.episode.captions.find(item => item.id === old.caption)!;
  caption.id = changed.caption;
  caption.narrationId = changed.narration;
  rebind(after);
  const report = compareClaimReviewRevisions(before, after);
  assert.deepEqual(report.changedSources, []);
  assert.equal(report.affectedClaims.length, 1);
  const claim = report.affectedClaims[0];
  assert.deepEqual([claim.claimId, claim.change, claim.previousDecisionNoLongerApplies],
    [old.claim, "dependencies-changed", false]);
  assert.equal(claim.before?.bindingHash, claim.after?.bindingHash);
  assert.deepEqual(claim.before?.dependents, dependents("z", "b-shared"));
  assert.deepEqual(claim.after?.dependents, dependents("y-new", "b-shared"));
  assert.deepEqual(report.affectedDependents, dependents("z", "y-new", "b-shared"));
  assert.deepEqual(report.retainedApprovalIds, [ids("m").claim, ids("z").claim]);
});

test("list order is immaterial to impact and only an exact approval on both sides is retained", () => {
  const before = fixture(), id = ids("z");
  before.episode.narration.push({ ...structuredClone(before.episode.narration[0]), id: "n-a-repeated" });
  before.episode.shots[0].narrationIds.push("n-a-repeated");
  before.episode.shots.push({ ...structuredClone(before.episode.shots[0]), id: "s-a-repeated" });
  before.episode.captions.push({ ...structuredClone(before.episode.captions[0]), id: "c-a-repeated", narrationId: "n-a-repeated" });
  rebind(before);
  const after = structuredClone(before);
  for (const rows of [after.episode.sources, after.episode.claims, after.episode.narration, after.episode.shots,
    after.episode.captions, after.evidence.sources, after.evidence.citations, after.evidence.claims, after.review.claims]) rows.reverse();
  for (const shot of after.episode.shots) shot.narrationIds.reverse();
  rebind(after);
  const report = compareClaimReviewRevisions(before, after);
  assert.notEqual(report.beforeContentHash, report.afterContentHash);
  assert.deepEqual(report.changedSources, []);
  assert.deepEqual(report.affectedClaims, []);
  assert.deepEqual(report.affectedDependents, empty());
  assert.deepEqual(report.retainedApprovalIds, [ids("m").claim, id.claim]);

  const decision = entry(after, "z").review;
  if (decision.status !== "approved") return assert.fail("Expected a fixture approval");
  decision.note += " This decision is separately recorded.";
  assert.deepEqual(compareClaimReviewRevisions(before, after).retainedApprovalIds, [ids("m").claim]);
  entry(after, "z").review = { status: "pending" };
  assert.deepEqual(compareClaimReviewRevisions(before, after).retainedApprovalIds, [ids("m").claim]);
});

test("each side is re-verified and another Episode, missing bytes or a copied stale decision cannot be compared", () => {
  const before = fixture(), other = structuredClone(before);
  other.episode.episode.id = "another-episode";
  rebind(other);
  for (const suffix of ["z", "m"]) approve(other, suffix);
  assert.throws(() => compareClaimReviewRevisions(before, other), { code: "CLAIM_REVIEW_UPDATE_EPISODE_MISMATCH" });
  const absent = structuredClone(before);
  absent.sourceBytes.delete(absent.evidence.sources[0].artifactId);
  assert.throws(() => compareClaimReviewRevisions(before, absent), { code: "EDITORIAL_SOURCE_MISSING" });
  assert.throws(() => compareClaimReviewRevisions(absent, before), { code: "EDITORIAL_SOURCE_MISSING" });
  const stale = structuredClone(before);
  correctedCapture(stale, "z");
  assert.throws(() => compareClaimReviewRevisions(before, stale), { code: "CLAIM_REVIEW_STALE" });
});
