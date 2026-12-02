import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EditorialEvidencePackage } from "../src/contracts/editorial-evidence";
import type { EpisodePackage } from "../src/contracts/episode";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { hashEditorialClaimBinding, hashEditorialEpisode, verifyEditorialEvidence } from "../src/platform/editorial-evidence";

type FixtureSource = {
  sourceId: string; repositoryPath: string; sha256: string; byteLength: number;
  excerpts: { id: string; claimId: string; startLine: number; endLine: number; text: string }[];
};
type FixtureManifest = { fixtureVersion: number; baseCommit: string; sources: FixtureSource[] };
const fixture = "scripts/fixtures/p3-1-a";
const output = resolve("out/editorial-evidence-contract");
const names = ["evidence.json", "editorial-evidence.json", "episode.json", "storyboard.md", "showcase-evidence.json"];
const sourceFiles = {
  "source-cache-storyboard": { path: "docs/episodes/cpu-cache/storyboard.md", file: "storyboard.md", mediaType: "text/plain" },
  "source-cache-showcase": { path: "docs/showcase/evidence.json", file: "showcase-evidence.json", mediaType: "application/json" },
} as const;
const changedClaim = "claim-cache-routes", independentClaim = "claim-cache-locality", illustration = "claim-repeat-access-example";
const repinMarker = "\n<!-- P3.1-B fixture recapture marker; the quoted lines are unchanged. -->\n";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = (bytes: Uint8Array) => ({ sha256: sha(bytes), byteLength: bytes.byteLength });
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const parse = <T,>(bytes: Buffer): T => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
const lookup = <T,>(list: readonly T[], predicate: (value: T) => boolean) => {
  const matches = list.filter(predicate);
  assert.equal(matches.length, 1);
  return matches[0];
};
const row = (bundle: EditorialEvidencePackage, id: string) => lookup(bundle.claims, claim => claim.claimId === id);
const verifiedClaim = (report: ReturnType<typeof verifyEditorialEvidence>, id: string) => lookup(report.claims, claim => claim.claimId === id);

await mkdir(output, { recursive: true });
await Promise.all(names.map(name => rm(join(output, name), { force: true })));
const temp = await mkdtemp(join(tmpdir(), "sciencemotion-editorial-evidence-"));
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", providerCalls: 0, renderCalls: 0,
  scope: "Offline contract acceptance using repository-authored teaching references and synthetic review decisions. Not independent scientific review or authorization to publish." };

try {
  report.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const [episodeBytes, manifestBytes] = await Promise.all([readFile(join(fixture, "episode.json")), readFile(join(fixture, "source-evidence.json"))]);
  const episode = parse<EpisodePackage>(episodeBytes), manifest = parse<FixtureManifest>(manifestBytes);
  assert.equal(manifest.fixtureVersion, 1);
  assert.equal(manifest.sources.length, Object.keys(sourceFiles).length);
  const store = new FileSystemArtifactStore(temp);
  const stored = await Promise.all(Object.entries(sourceFiles).map(async ([sourceId, entry]) => {
    const original = lookup(manifest.sources, source => source.sourceId === sourceId);
    const bytes = await readFile(entry.path);
    assert.equal(original.repositoryPath, entry.path);
    assert.deepEqual(fingerprint(bytes), { sha256: original.sha256, byteLength: original.byteLength });
    const retained = await store.put({ bytes, kind: "document", mediaType: entry.mediaType });
    const artifactId = `sha256:${original.sha256}` as const;
    assert.equal(retained.id, artifactId);
    assert.equal(retained.sizeBytes, original.byteLength);
    return { sourceId, artifactId, byteLength: retained.sizeBytes, mediaType: entry.mediaType, file: entry.file,
      repositoryPath: entry.path, sha256: original.sha256 };
  }));

  // Read the bytes back through a fresh store instance. The validator receives local retained bytes, not URLs.
  const reader = new FileSystemArtifactStore(temp);
  const retained = new Map<string, Uint8Array>();
  for (const input of stored) {
    const bytes = await reader.read(input.artifactId);
    assert.ok(bytes, `Missing retained source ${input.sourceId}`);
    assert.deepEqual(fingerprint(bytes), { sha256: input.sha256, byteLength: input.byteLength });
    const metadata = await reader.get(input.artifactId);
    assert.equal(metadata?.mediaType, input.mediaType);
    retained.set(input.artifactId, bytes);
  }
  const [routeSource, localitySource] = Object.keys(sourceFiles).map(id => lookup(manifest.sources, source => source.sourceId === id));
  const route = lookup(routeSource.excerpts, excerpt => excerpt.claimId === changedClaim);
  const locality = lookup(localitySource.excerpts, excerpt => excerpt.claimId === independentClaim);
  const localityText = "缓存有效，靠的是局部性：刚用过的数据可能再用，相邻的数据也常被连续访问。";
  assert.equal(JSON.parse("{" + locality.text.trim().replace(/,$/, "") + "}").text, localityText);

  const bundle: EditorialEvidencePackage = {
    schemaVersion: "1.0.0", episode: { id: episode.episode.id, contentHash: hashEditorialEpisode(episode) },
    sources: stored.map(({ sourceId, artifactId, byteLength, mediaType }) => ({ sourceId, artifactId, byteLength, mediaType })),
    citations: [
      { id: route.id, sourceId: routeSource.sourceId, locator: { kind: "utf8-lines", startLine: route.startLine, endLine: route.endLine, quote: route.text } },
      { id: locality.id, sourceId: localitySource.sourceId, locator: { kind: "json-pointer", pointer: "/audioFinishing/shots/2/text", expected: localityText } },
    ],
    claims: [
      { claimId: changedClaim, kind: "factual", citationIds: [route.id], review: { status: "pending" } },
      { claimId: independentClaim, kind: "factual", citationIds: [locality.id], review: { status: "pending" } },
      { claimId: illustration, kind: "illustrative", citationIds: [], disclosure: "示意，不是硬件实测。", review: { status: "pending" } },
    ],
  };
  const pending = verifyEditorialEvidence(episode, bundle, retained);
  assert.deepEqual(pending.summary, { factual: 2, illustrative: 1, pending: 3, approved: 0, rejected: 0 });
  function review(value: EditorialEvidencePackage, claimId: string, status: "approved" | "rejected") {
    const stamp = { status, reviewerId: "p3-fixture-reviewer", reviewedAt: episode.sources[0].retrievedAt,
      note: "Synthetic test decision for the editorial contract, not a publication approval.",
      bindingHash: hashEditorialClaimBinding(episode, value, claimId) };
    row(value, claimId).review = stamp;
    assert.equal(hashEditorialClaimBinding(episode, value, claimId), stamp.bindingHash, "Review data must not bind to itself");
  }
  for (const id of [changedClaim, independentClaim]) review(bundle, id, "approved");
  const baseline = verifyEditorialEvidence(episode, bundle, retained);
  assert.deepEqual(baseline.summary, { factual: 2, illustrative: 1, pending: 1, approved: 2, rejected: 0 });
  assert.equal(verifiedClaim(baseline, illustration).kind, "illustrative");
  assert.deepEqual(verifiedClaim(baseline, illustration).citationIds, []);

  const withRejection = structuredClone(bundle);
  review(withRejection, changedClaim, "rejected");
  const allThreeStates = verifyEditorialEvidence(episode, withRejection, retained);
  assert.deepEqual(allThreeStates.summary, { factual: 2, illustrative: 1, pending: 1, approved: 1, rejected: 1 });
  assert.equal(verifiedClaim(allThreeStates, changedClaim).status, "rejected");
  assert.deepEqual(verifiedClaim(allThreeStates, independentClaim), verifiedClaim(baseline, independentClaim));

  const negativeCases: { scenario: string; code: string }[] = [];
  function reject(scenario: string, code: string, pkg: EpisodePackage, value: unknown, bytes = retained) {
    assert.throws(() => verifyEditorialEvidence(pkg, value, bytes), { code });
    negativeCases.push({ scenario, code });
  }
  const wrongEpisode = structuredClone(bundle);
  wrongEpisode.episode.contentHash = "0".repeat(64);
  reject("incorrect-episode-binding", "EDITORIAL_EPISODE_MISMATCH", episode, wrongEpisode);
  const wrongLines = structuredClone(bundle);
  const lines = wrongLines.citations[0].locator;
  assert.equal(lines.kind, "utf8-lines");
  lines.quote += "!";
  reject("fabricated-line-quote", "EDITORIAL_LOCATOR_MISMATCH", episode, wrongLines);
  const wrongPointer = structuredClone(bundle);
  const pointer = wrongPointer.citations[1].locator;
  assert.equal(pointer.kind, "json-pointer");
  pointer.pointer = "/audioFinishing/shots/0/text";
  reject("wrong-json-excerpt", "EDITORIAL_LOCATOR_MISMATCH", episode, wrongPointer);
  const missingSource = new Map(retained), originalRoute = stored[0];
  missingSource.delete(originalRoute.artifactId);
  reject("missing-source-capture", "EDITORIAL_SOURCE_MISSING", episode, bundle, missingSource);
  const corruptSource = new Map(retained), changedBytes = Buffer.from(retained.get(originalRoute.artifactId)!);
  changedBytes[0] ^= 1;
  corruptSource.set(originalRoute.artifactId, changedBytes);
  reject("mutated-source-capture", "EDITORIAL_SOURCE_MISMATCH", episode, bundle, corruptSource);
  const unsupportedApproval = structuredClone(bundle);
  row(unsupportedApproval, changedClaim).citationIds = [];
  unsupportedApproval.citations = unsupportedApproval.citations.filter(citation => citation.id !== route.id);
  review(unsupportedApproval, changedClaim, "approved");
  reject("approved-factual-claim-without-citations", "EDITORIAL_REVIEW_INVALID", episode, unsupportedApproval);

  function assertStale(scenario: string, pkg: EpisodePackage, value: EditorialEvidencePackage, bytes: Map<string, Uint8Array>) {
    const previous = verifiedClaim(baseline, changedClaim), unrelated = verifiedClaim(baseline, independentClaim);
    const nextHash = hashEditorialClaimBinding(pkg, value, changedClaim);
    assert.notEqual(nextHash, previous.bindingHash);
    assert.equal(hashEditorialClaimBinding(pkg, value, independentClaim), unrelated.bindingHash);
    reject(scenario, "EDITORIAL_REVIEW_STALE", pkg, value, bytes);
    row(value, changedClaim).review = { status: "pending" };
    const afterReset = verifyEditorialEvidence(pkg, value, bytes);
    const changed = verifiedClaim(afterReset, changedClaim), unaffected = verifiedClaim(afterReset, independentClaim);
    assert.equal(changed.status, "pending");
    assert.equal(changed.bindingHash, nextHash);
    assert.equal(unaffected.status, "approved");
    assert.deepEqual(unaffected, unrelated);
    return { scenario, changedClaimId: changedClaim, previousBindingHash: previous.bindingHash, currentBindingHash: nextHash,
      unaffected, afterReset: afterReset.summary };
  }
  const revisedEpisode = structuredClone(episode), reboundClaim = structuredClone(bundle);
  const fixtureCaveat = "Fixture variant. Further scope review is requested.";
  lookup(revisedEpisode.claims, claim => claim.id === changedClaim).caveats.push(fixtureCaveat);
  reboundClaim.episode.contentHash = hashEditorialEpisode(revisedEpisode);
  const changedReview = assertStale("edited-claim-scope", revisedEpisode, reboundClaim, retained);

  // The literal citation still matches. A review must nonetheless bind to the previous capture, not a substituted revision.
  const revisedBytes = Buffer.concat([retained.get(originalRoute.artifactId)!, Buffer.from(repinMarker)]);
  const newPin = await store.put({ bytes: revisedBytes, kind: "document", mediaType: originalRoute.mediaType });
  const newArtifactId = `sha256:${sha(revisedBytes)}` as const;
  assert.equal(newPin.id, newArtifactId);
  assert.notEqual(newArtifactId, originalRoute.artifactId);
  const repinned = structuredClone(bundle), revisedCaptures = new Map(retained), revisedSource = repinned.sources[0];
  revisedSource.artifactId = newArtifactId;
  revisedSource.byteLength = newPin.sizeBytes;
  const recapture = await reader.read(newArtifactId);
  assert.ok(recapture);
  assert.deepEqual(Buffer.from(recapture), revisedBytes);
  revisedCaptures.set(newArtifactId, recapture);
  const repinnedReview = assertStale("repinned-source-capture", episode, repinned, revisedCaptures);

  assert.deepEqual(verifyEditorialEvidence(parse<EpisodePackage>(episodeBytes), bundle, retained), baseline);
  const bundleBytes = Buffer.from(serialize(bundle));
  await Promise.all([
    writeFile(join(output, "episode.json"), episodeBytes), writeFile(join(output, "editorial-evidence.json"), bundleBytes),
    ...stored.map(source => writeFile(join(output, source.file), retained.get(source.artifactId)!)),
  ]);
  Object.assign(report, { status: "passed", sourceRevision: manifest.baseCommit, retainedSourcesReopened: true,
    inputs: { episode: { file: "episode.json", ...fingerprint(episodeBytes) }, bundle: { file: "editorial-evidence.json", ...fingerprint(bundleBytes) }, sources: stored },
    baseline, allThreeStates, negativeCases, staleReviews: [{ ...changedReview, fixtureCaveat }, { ...repinnedReview,
      previousArtifactId: originalRoute.artifactId, currentArtifactId: newArtifactId, fixtureRecaptureSuffix: repinMarker }] });
  console.log("Verified an offline editorial evidence package with two locator types and all three review states.");
  console.log("Verified stale reviews do not carry over when a claim or source capture changes, while an independent approval stays valid.");
} catch (error) {
  Object.assign(report, { status: "failed", failure: error instanceof Error ? error.message : String(error) });
  throw error;
} finally {
  await rm(temp, { recursive: true, force: true });
  await writeFile(join(output, "evidence.json"), serialize(report));
}
