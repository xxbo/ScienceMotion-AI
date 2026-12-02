import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EpisodePackage } from "../src/contracts/episode";

type Excerpt = { id: string; claimId: string; startLine: number; endLine: number; text: string };
type FixtureSource = { sourceId: string; repositoryPath: string; sha256: string; byteLength: number; excerpts: Excerpt[] };
type FixtureEvidence = { fixtureVersion: number; baseCommit: string; sources: FixtureSource[] };

const fixture = "scripts/fixtures/p3-1-a";
const legacy = "episodes/cpu-cache/episode.json";
const output = resolve("out/editorial-contract-baseline");
const pinnedFiles = new Map([
  ["docs/episodes/cpu-cache/storyboard.md", "storyboard.md"],
  ["docs/showcase/evidence.json", "showcase-evidence.json"],
]);
const outputFiles = ["evidence.json", "episode.json", "source-evidence.json", ...pinnedFiles.values()];
const sourceOrigin = "https://github.com/xxbo/ScienceMotion-AI/blob/";
const illustrativeLabel = "示意，不是硬件实测";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = (bytes: Buffer) => ({ sha256: digest(bytes), byteLength: bytes.length });
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const json = <T,>(bytes: Buffer): T => JSON.parse(decode(bytes)) as T;
const read = (name: string) => readFile(join(fixture, name));
const save = (name: string, data: unknown) => writeFile(join(output, name), JSON.stringify(data, null, 2) + "\n");

class TraceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function check(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new TraceError(code, message);
}

/** Fixture-specific checks. This is not a new production editorial schema or approval gate. */
function traceFixture(episode: EpisodePackage, evidence: FixtureEvidence, retained: ReadonlyMap<string, Buffer>) {
  check(evidence.fixtureVersion === 1 && /^[a-f0-9]{40}$/.test(evidence.baseCommit), "INVALID_PIN", "Expected a full repository source revision");
  check(evidence.sources.length === pinnedFiles.size && episode.sources.length === pinnedFiles.size,
    "SOURCE_SET_MISMATCH", "Fixture source set is incomplete");
  const indexedSources = new Set<string>(), indexedPaths = new Set<string>(), excerptIds = new Set<string>();
  const support = new Map<string, (Excerpt & { sourceId: string })[]>();
  const sources = evidence.sources.map(({ sourceId, repositoryPath, excerpts, sha256, byteLength }) => {
    const source = episode.sources.find(row => row.id === sourceId), file = pinnedFiles.get(repositoryPath);
    check(source && file && !indexedSources.has(sourceId) && !indexedPaths.has(repositoryPath),
      "SOURCE_SET_MISMATCH", "Missing, unsupported or duplicate fixture source " + sourceId);
    indexedSources.add(sourceId);
    indexedPaths.add(repositoryPath);
    const bytes = retained.get(repositoryPath);
    check(bytes && bytes.length === byteLength && digest(bytes) === sha256, "SOURCE_BYTES_MISMATCH", "Source bytes differ for " + sourceId);
    check(excerpts.length === 1, "EXCERPT_SET_MISMATCH", "Expected one pinned line range for " + sourceId);
    const [excerpt] = excerpts, { id, claimId, startLine, endLine, text } = excerpt;
    const lines = decode(bytes).split("\n");
    check(Number.isSafeInteger(startLine) && startLine >= 1 && Number.isSafeInteger(endLine) && endLine >= startLine && endLine <= lines.length,
      "INVALID_EXCERPT_RANGE", "Line range is outside the pinned source for " + id);
    check(text.trim() && lines.slice(startLine - 1, endLine).join("\n") === text,
      "EXCERPT_TEXT_MISMATCH", "Excerpt differs from the pinned source at " + id);
    const anchor = "#L" + startLine + (endLine === startLine ? "" : "-L" + endLine);
    check(source.url === sourceOrigin + evidence.baseCommit + "/" + repositoryPath + anchor, "SOURCE_LOCATOR_MISMATCH",
      "Episode source URL does not identify the pinned range for " + sourceId);
    check(episode.claims.some(claim => claim.id === claimId) && !excerptIds.has(id), "EXCERPT_SET_MISMATCH", "Unlinked or duplicate excerpt " + id);
    excerptIds.add(id);
    const row = { ...excerpt, sourceId };
    support.set(claimId, [...(support.get(claimId) ?? []), row]);
    return { ...source, repositoryPath, file, sha256, byteLength };
  });

  const claims = new Map(episode.claims.map(claim => {
    const excerpts = support.get(claim.id) ?? [];
    const mode = claim.confidence === "illustrative" ? "illustrative" : "repository-source-linked";
    if (mode === "illustrative") {
      check(!claim.sourceIds.length && !excerpts.length && claim.caveats.some(text => text.includes(illustrativeLabel)),
        "ILLUSTRATION_MISLABELLED", "Illustration must remain explicitly labelled and separate from evidence-backed claims");
    } else {
      check(claim.sourceIds.length > 0 && excerpts.length === claim.sourceIds.length &&
        claim.sourceIds.every(id => excerpts.some(excerpt => excerpt.sourceId === id)),
      "CLAIM_EVIDENCE_MISMATCH", "Claim lacks its own pinned source excerpt: " + claim.id);
    }
    return [claim.id, { ...claim, mode, excerpts }] as const;
  }));

  let cursor = 0;
  const shots = episode.shots.map(shot => {
    const startFrame = cursor;
    cursor += shot.durationFrames;
    return { ...shot, startFrame, endFrame: cursor };
  });
  const usedClaims = new Set<string>();
  const trace = episode.narration.map(narration => {
    const shot = shots.find(row => row.narrationIds.includes(narration.id));
    const caption = episode.captions.find(row => row.narrationId === narration.id);
    const { startFrame, endFrame } = narration.timing;
    check(shot && caption && shot.startFrame === startFrame && shot.endFrame === endFrame &&
      caption.startFrame === startFrame && caption.endFrame === endFrame && caption.text === narration.text,
    "TRACE_RANGE_MISMATCH", "Narration, shot and caption must cover the same fixture span for " + narration.id);
    check(narration.claimIds.length === 1, "CLAIM_EVIDENCE_MISMATCH", "Expected one claim in each fixture narration segment");
    const claim = claims.get(narration.claimIds[0]);
    check(claim && !usedClaims.has(claim.id), "CLAIM_EVIDENCE_MISMATCH", "Missing or repeated fixture claim");
    usedClaims.add(claim.id);
    if (claim.mode === "illustrative") {
      check(narration.text.includes(illustrativeLabel) && caption.text.includes(illustrativeLabel) && shot.sceneIntent.data?.illustrative === true,
        "ILLUSTRATION_MISLABELLED", "The illustrative segment's designation must reach narration, caption and shot");
    }
    return { narrationId: narration.id, text: narration.text, startFrame, endFrame, shotId: shot.id, captionId: caption.id, claim };
  });
  check(trace.length === 3 && usedClaims.size === claims.size && shots.length === trace.length && episode.captions.length === trace.length &&
    trace.filter(row => row.claim.mode === "repository-source-linked").length === 2,
  "CLAIM_EVIDENCE_MISMATCH", "Expected two source-linked rows and one illustrative row");
  return { sources, trace };
}

function validateEpisode(path: string) {
  const result = spawnSync(process.execPath, ["scripts/validate-episode.mjs", path], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 });
  if (result.error) throw result.error;
  return result;
}

await mkdir(output, { recursive: true });
await Promise.all(outputFiles.map(file => rm(join(output, file), { force: true })));
const temp = await mkdtemp(join(tmpdir(), "sciencemotion-editorial-baseline-"));
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", providerCalls: 0, renderCalls: 0,
  scope: "Offline reference integrity for repository teaching material. Not independent scientific verification or a production approval policy." };

try {
  report.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const [episodeBytes, manifestBytes, legacyBefore] = await Promise.all([read("episode.json"), read("source-evidence.json"), readFile(legacy)]);
  const sources = new Map(await Promise.all([...pinnedFiles.keys()].map(async path => [path, await readFile(path)] as const)));
  const episode = json<EpisodePackage>(episodeBytes), manifest = json<FixtureEvidence>(manifestBytes);
  for (const path of [legacy, join(fixture, "episode.json")]) {
    const result = validateEpisode(path);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const { sources: sourceRows, trace } = traceFixture(episode, manifest, sources);
  const legacyEpisode = json<EpisodePackage>(legacyBefore);
  assert.equal(legacyEpisode.schemaVersion, "1.0.0");
  assert.equal(legacyEpisode.sources.length, 0, "The compatibility witness is the unchanged, source-less legacy episode");
  assert.equal(episode.assets.length + episode.audioCues.length, 0);

  const rejected: { scenario: string; check: string; diagnostic: string }[] = [];
  const references: [string, (value: EpisodePackage) => void, RegExp][] = [
    ["dangling-source", value => { value.claims[0].sourceIds = ["missing-source"]; }, /references missing source missing-source/],
    ["dangling-claim", value => { value.narration[0].claimIds = ["missing-claim"]; }, /references missing claim missing-claim/],
    ["dangling-shot-narration", value => { value.shots[0].narrationIds = ["missing-narration"]; }, /shot .* references missing narration missing-narration/],
    ["dangling-caption-narration", value => { value.captions[0].narrationId = "missing-narration"; }, /caption .* references missing narration missing-narration/],
  ];
  for (const [scenario, change, diagnostic] of references) {
    const value = structuredClone(episode), path = join(temp, scenario + ".json");
    change(value);
    await writeFile(path, JSON.stringify(value));
    const result = validateEpisode(path);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Episode semantic validation failed/);
    assert.match(result.stderr, diagnostic);
    rejected.push({ scenario, check: "existing-episode-validator", diagnostic: result.stderr.trim().split("\n").at(-1)!.replace(/^- /, "") });
  }

  const expectRejection = (scenario: string, code: string, value: EpisodePackage, companion: FixtureEvidence, documents = sources) => {
    assert.throws(() => traceFixture(value, companion, documents),
      (error: unknown) => error instanceof TraceError && error.code === code);
    rejected.push({ scenario, check: "offline-fixture-trace", diagnostic: code });
  };
  const wrongBytes = new Map(sources), firstPath = manifest.sources[0].repositoryPath;
  const modified = Buffer.from(wrongBytes.get(firstPath)!);
  modified[0] ^= 1;
  wrongBytes.set(firstPath, modified);
  expectRejection("changed-source-bytes", "SOURCE_BYTES_MISMATCH", episode, manifest, wrongBytes);
  const wrongQuote = structuredClone(manifest);
  wrongQuote.sources[0].excerpts[0].text += "!";
  expectRejection("changed-excerpt", "EXCERPT_TEXT_MISMATCH", episode, wrongQuote);
  const wrongAnchor = structuredClone(episode);
  wrongAnchor.sources[0].url = wrongAnchor.sources[0].url.replace(/#L\d.*$/, "#L1");
  expectRejection("unpinned-locator", "SOURCE_LOCATOR_MISMATCH", wrongAnchor, manifest);
  const unsupported = structuredClone(episode);
  unsupported.claims[0].sourceIds = [];
  expectRejection("factual-claim-without-evidence", "CLAIM_EVIDENCE_MISMATCH", unsupported, manifest);
  const misleading = structuredClone(episode);
  misleading.claims.find(claim => claim.confidence === "illustrative")!.caveats = [];
  expectRejection("unlabelled-illustration", "ILLUSTRATION_MISLABELLED", misleading, manifest);

  assert.deepEqual(await readFile(legacy), legacyBefore);
  await Promise.all([
    writeFile(join(output, "episode.json"), episodeBytes),
    writeFile(join(output, "source-evidence.json"), manifestBytes),
    ...sourceRows.map(source => writeFile(join(output, source.file), sources.get(source.repositoryPath)!)),
  ]);
  Object.assign(report, { status: "passed", episodeId: episode.episode.id, episodeSchemaVersion: episode.schemaVersion,
    sourceRevision: manifest.baseCommit, inputs: { episode: fingerprint(episodeBytes), fixtureManifest: fingerprint(manifestBytes) },
    legacyEpisode: { id: legacyEpisode.episode.id, file: legacy, sources: legacyEpisode.sources.length, ...fingerprint(legacyBefore), accepted: true },
    sources: sourceRows, trace, rejected });
  console.log("Verified two pinned source-to-claim-to-narration traces and one labelled illustration without provider calls.");
  console.log("Verified the unchanged legacy episode and nine focused rejection cases.");
} catch (error) {
  Object.assign(report, { status: "failed", failure: error instanceof Error ? error.message : String(error) });
  throw error;
} finally {
  await rm(temp, { recursive: true, force: true });
  await save("evidence.json", report);
}
