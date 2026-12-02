import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { EditorialClaimReview, EditorialEvidencePackage, EditorialSourceCapture } from "../contracts/editorial-evidence";
import type { EpisodePackage } from "../contracts/episode";
import { hashEditorialClaimBinding, hashEditorialEpisode, verifyEditorialEvidence } from "./editorial-evidence";

const time = "2026-12-02T00:00:00.000Z";
const sampleQuote = "第二行\nthird line";
const pending = (): EditorialClaimReview => ({ status: "pending" });

function capture(
  sourceId: string, input: string | Uint8Array, mediaType: EditorialSourceCapture["mediaType"] = "text/plain",
) {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const record: EditorialSourceCapture = { sourceId, artifactId: `sha256:${hash}`, byteLength: bytes.length, mediaType };
  return { record, bytes };
}

function fixture() {
  const inputs = [
    capture("methods", "first line\r\n第二行\r\nthird line\r\n", "text/markdown"),
    capture("results", '{"timing":{"wait/ns":[null,{"~mean":11}]},"comment":"data"}', "application/json"),
    capture("notes", "Independent source\n"),
  ];
  const episode: EpisodePackage = {
    schemaVersion: "1.0.0",
    episode: { id: "editorial-unit", title: "Evidence unit fixture", language: "en", audience: "General",
      durationFrames: 24, fps: 24, outputProfile: { width: 640, height: 360 } },
    sources: inputs.map(({ record }) => ({ id: record.sourceId, title: record.sourceId, publisher: "Fixture",
      url: `https://example.invalid/${record.sourceId}`, retrievedAt: time })),
    claims: [
      { id: "fact-a", statement: "The example mean was 11 ns.", sourceIds: ["methods", "results"], confidence: "medium",
        caveats: ["Example data only"], value: 11, unit: "ns" },
      { id: "fact-b", statement: "A second statement.", sourceIds: ["notes"], confidence: "high", caveats: [] },
      { id: "example", statement: "An imagined comparison.", sourceIds: [], confidence: "illustrative", caveats: ["Not measured"] },
    ],
    narration: [{ id: "narration", text: "Test", claimIds: ["fact-a", "fact-b", "example"], timing: { startFrame: 0, endFrame: 24 } }],
    shots: [{ id: "shot", sceneType: "placeholder", durationFrames: 24, narrationIds: ["narration"],
      sceneIntent: { summary: "A fixture" }, transition: "cut" }],
    assets: [], audioCues: [], captions: [],
  };
  const bundle: EditorialEvidencePackage = {
    schemaVersion: "1.0.0",
    episode: { id: episode.episode.id, contentHash: hashEditorialEpisode(episode) },
    sources: inputs.map(({ record }) => record),
    citations: [
      { id: "cite-quote", sourceId: "methods", locator: { kind: "utf8-lines", startLine: 2, endLine: 3, quote: sampleQuote } },
      { id: "cite-data", sourceId: "results", locator: { kind: "json-pointer", pointer: "/timing/wait~1ns/1/~0mean", expected: 11 } },
      { id: "cite-notes", sourceId: "notes", locator: { kind: "utf8-lines", startLine: 1, endLine: 1, quote: "Independent source" } },
    ],
    claims: [
      { claimId: "fact-a", kind: "factual", citationIds: ["cite-quote", "cite-data"], review: pending() },
      { claimId: "fact-b", kind: "factual", citationIds: ["cite-notes"], review: pending() },
      { claimId: "example", kind: "illustrative", citationIds: [], disclosure: "An illustration, not an observation", review: pending() },
    ],
  };
  const bytes = new Map<string, Uint8Array>(inputs.map(({ record, bytes }) => [record.artifactId, bytes]));
  return { episode, bundle, bytes };
}

type Fixture = ReturnType<typeof fixture>;
const verify = ({ episode, bundle, bytes }: Fixture) => verifyEditorialEvidence(episode, bundle, bytes);
const fail = (f: Fixture, code: string) => assert.throws(() => verify(f), { code });
const rebind = (f: Fixture) => { f.bundle.episode.contentHash = hashEditorialEpisode(f.episode); };

function recordReview(f: Fixture, claimId: string, status: "approved" | "rejected" = "approved") {
  const row = f.bundle.claims.find(item => item.claimId === claimId)!;
  row.review = { status, reviewerId: "editor-one", reviewedAt: time, note: "Decision recorded",
    bindingHash: hashEditorialClaimBinding(f.episode, f.bundle, claimId) };
}

function replaceCapture(f: Fixture, source: EditorialSourceCapture, input: string | Uint8Array) {
  const current = capture(source.sourceId, input, source.mediaType);
  f.bytes.delete(source.artifactId);
  f.bytes.set(current.record.artifactId, current.bytes);
  Object.assign(source, current.record);
}

test("evidence verifies exact UTF-8 lines and escaped JSON Pointer data, with distinct recorded review states", () => {
  const f = fixture();
  recordReview(f, "fact-a");
  recordReview(f, "fact-b", "rejected");
  const report = verify(f);
  assert.deepEqual(report.summary, { factual: 2, illustrative: 1, pending: 1, approved: 1, rejected: 1 });
});

test("optional companion requires its own version and strict fields without altering the legacy Episode schema", () => {
  const f = fixture();
  for (const invalid of [null, [], { ...f.bundle, schemaVersion: "2.0.0" }, { ...f.bundle, providerConfig: {} },
    { ...f.bundle, sources: [{ ...f.bundle.sources[0], mediaType: "application/pdf" }] }]) {
    assert.throws(() => verifyEditorialEvidence(f.episode, invalid, f.bytes), { code: "EDITORIAL_SCHEMA_INVALID" });
  }
  const reordered = Object.fromEntries(Object.entries(f.episode).reverse()) as unknown as EpisodePackage;
  assert.equal(hashEditorialEpisode(reordered), f.bundle.episode.contentHash);
  assert.doesNotThrow(() => verifyEditorialEvidence(reordered, f.bundle, f.bytes));
  f.episode.episode.title = "Different content under the same ID";
  fail(f, "EDITORIAL_EPISODE_MISMATCH");
  rebind(f);
  f.bundle.episode.id = "another-episode";
  fail(f, "EDITORIAL_EPISODE_MISMATCH");
});

test("duplicate, unknown, unused and misattributed evidence links are rejected", () => {
  const cases: Array<(f: Fixture) => void> = [
    f => { f.episode.sources.push(structuredClone(f.episode.sources[0])); rebind(f); },
    f => { f.episode.claims.push(structuredClone(f.episode.claims[0])); rebind(f); },
    f => f.bundle.sources.push(structuredClone(f.bundle.sources[0])),
    f => f.bundle.citations.push(structuredClone(f.bundle.citations[0])),
    f => f.bundle.claims.push(structuredClone(f.bundle.claims[0])),
    f => { f.bundle.sources[0].sourceId = "unknown-source"; },
    f => { f.bundle.citations[0].sourceId = "unknown-source"; },
    f => { f.bundle.claims[0].claimId = "unknown-claim"; },
    f => { f.bundle.claims[0].citationIds = ["cite-quote", "missing-citation"]; },
    f => { f.bundle.claims[0].citationIds = ["cite-quote", "cite-data", "cite-notes"]; },
    f => f.bundle.citations.push({ ...structuredClone(f.bundle.citations[0]), id: "unlinked-quote" }),
  ];
  for (const act of cases) {
    const f = fixture();
    act(f);
    fail(f, "EDITORIAL_REFERENCE_INVALID");
  }
});

test("the capture digest and length protect exact incoming bytes and UTF-8 decoding", () => {
  const f = fixture(), source = f.bundle.sources[0];
  const original = f.bytes.get(source.artifactId)!;
  f.bytes.delete(source.artifactId);
  fail(f, "EDITORIAL_SOURCE_MISSING");
  f.bytes.set(source.artifactId, Uint8Array.from(original, (byte, i) => i === 0 ? byte ^ 1 : byte));
  fail(f, "EDITORIAL_SOURCE_MISMATCH");
  f.bytes.set(source.artifactId, original);
  source.byteLength++;
  fail(f, "EDITORIAL_SOURCE_MISMATCH");
  source.byteLength--;
  replaceCapture(f, source, Uint8Array.from([0xc3, 0x28]));
  fail(f, "EDITORIAL_SOURCE_MISMATCH");
});

test("line locators reject reversed or unavailable ranges and tampered quotes", () => {
  for (const locator of [
    { kind: "utf8-lines", startLine: 3, endLine: 2, quote: sampleQuote },
    { kind: "utf8-lines", startLine: 2, endLine: 99, quote: sampleQuote },
    { kind: "utf8-lines", startLine: 2, endLine: 3, quote: "第二行\nchanged text" },
  ] as const) {
    const f = fixture();
    f.bundle.citations[0].locator = locator;
    fail(f, "EDITORIAL_LOCATOR_MISMATCH");
  }
});

test("JSON Pointer locators use typed scalars, own properties and canonical array indices", () => {
  for (const locator of [
    { kind: "json-pointer", pointer: "/timing/wait~1ns/1/~0mean", expected: "11" },
    { kind: "json-pointer", pointer: "/timing/wait~1ns/01/~0mean", expected: 11 },
    { kind: "json-pointer", pointer: "/timing/wait~1ns/length", expected: 2 },
    { kind: "json-pointer", pointer: "/timing/wait~1ns/-", expected: null },
    { kind: "json-pointer", pointer: "/timing/wait~1ns/10", expected: null },
    { kind: "json-pointer", pointer: "", expected: null },
  ] as const) {
    const f = fixture();
    f.bundle.citations[1].locator = locator;
    fail(f, "EDITORIAL_LOCATOR_MISMATCH");
  }
  const badEscape = fixture();
  badEscape.bundle.citations[1].locator = { kind: "json-pointer", pointer: "/timing~2", expected: null };
  fail(badEscape, "EDITORIAL_SCHEMA_INVALID");
  const malformed = fixture();
  replaceCapture(malformed, malformed.bundle.sources[1], '{"incomplete":');
  fail(malformed, "EDITORIAL_LOCATOR_MISMATCH");
  const ambiguous = fixture();
  replaceCapture(ambiguous, ambiguous.bundle.sources[1], '{"reading":10,"\\u0072eading":11}');
  ambiguous.bundle.citations[1].locator = { kind: "json-pointer", pointer: "/reading", expected: 11 };
  fail(ambiguous, "EDITORIAL_LOCATOR_MISMATCH");
  const wrongType = fixture();
  wrongType.bundle.sources[1].mediaType = "text/plain";
  fail(wrongType, "EDITORIAL_LOCATOR_MISMATCH");
});

test("factual approval requires citations for all declared sources, unlike a pending record", () => {
  const f = fixture();
  f.bundle.claims[0].citationIds = ["cite-quote"];
  f.bundle.citations.splice(1, 1);
  assert.doesNotThrow(() => verify(f));
  recordReview(f, "fact-a");
  fail(f, "EDITORIAL_REVIEW_INVALID");
  f.episode.claims[0].sourceIds = [];
  f.bundle.claims[0].citationIds = [];
  f.bundle.citations.shift();
  rebind(f);
  recordReview(f, "fact-a");
  fail(f, "EDITORIAL_REVIEW_INVALID");
});

test("illustrative evidence requires the Episode classification and a disclosure", () => {
  const f = fixture();
  f.episode.claims[2].confidence = "low";
  rebind(f);
  fail(f, "EDITORIAL_CLAIM_MISMATCH");
  f.episode.claims[2].confidence = "illustrative";
  rebind(f);
  const illustration = f.bundle.claims.find(row => row.kind === "illustrative")!;
  illustration.disclosure = "   ";
  fail(f, "EDITORIAL_SCHEMA_INVALID");
});

test("multiple valid citations per source and shared citations do not impose fixture-only cardinality", () => {
  const f = fixture();
  const [first, second] = f.bundle.claims;
  if (first.kind !== "factual" || second.kind !== "factual") assert.fail("Missing fixture facts");
  f.bundle.citations.push({ id: "cite-first-line", sourceId: "methods",
    locator: { kind: "utf8-lines", startLine: 1, endLine: 1, quote: "first line" } });
  first.citationIds.push("cite-first-line");
  f.episode.claims[1].sourceIds.push("methods");
  second.citationIds.push("cite-quote");
  rebind(f);
  recordReview(f, "fact-a");
  recordReview(f, "fact-b");
  assert.equal(verify(f).summary.approved, 2);
  f.episode.claims[0].sourceIds.reverse();
  first.citationIds.reverse();
  rebind(f);
  assert.equal(verify(f).summary.approved, 2);
});

test("a recorded review requires a real UTC time and is stale after an illustration's disclosure changes", () => {
  const f = fixture();
  recordReview(f, "example");
  const illustration = f.bundle.claims.find(row => row.kind === "illustrative")!;
  const review = illustration.review;
  if (review.status !== "approved") assert.fail("Missing fixture approval");
  review.reviewedAt = "2026-02-30T00:00:00Z";
  fail(f, "EDITORIAL_REVIEW_INVALID");
  review.reviewedAt = time;
  assert.doesNotThrow(() => verify(f));
  illustration.disclosure += " with a different assumption";
  fail(f, "EDITORIAL_REVIEW_STALE");
});

test("factual review binds exact claim and source inputs without invalidating unrelated reviews", () => {
  for (const change of [
    (f: Fixture) => { f.episode.claims[0].caveats.push("Different study conditions"); rebind(f); },
    (f: Fixture) => { replaceCapture(f, f.bundle.sources[0], "first line\r\n第二行\r\nthird line\r\nNew footnote"); },
  ]) {
    const f = fixture();
    recordReview(f, "fact-a");
    recordReview(f, "fact-b");
    const unaffected = structuredClone(f.bundle.claims[1].review);
    change(f);
    assert.equal(unaffected.status, "approved");
    if (unaffected.status !== "approved") assert.fail("Missing unrelated approval");
    assert.equal(hashEditorialClaimBinding(f.episode, f.bundle, "fact-b"), unaffected.bindingHash);
    fail(f, "EDITORIAL_REVIEW_STALE");
    f.bundle.claims[0].review = pending();
    assert.deepEqual(f.bundle.claims[1].review, unaffected);
    assert.doesNotThrow(() => verify(f));
  }
});
