import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProviderIngressReceipt, ProviderOutcome } from "../src/contracts/provider-ingress";
import type { ReferenceIntakePackage } from "../src/contracts/reference-intake";
import { replayProviderInvocation } from "../src/platform/provider-replay";

const output = resolve("out/github-research-evidence");
const fixtures = "scripts/fixtures/p3-2-b";
const owner = "xxbo", repository = "ScienceMotion-AI";
const pin = "221b5db3fa27f03f05f2016bb2254fc769f5c41c";
const syntheticPin = "5".repeat(40);
const expectedAdapter = { id: "github.contents", version: "1.0.0" };
const maxWireBytes = 16_384;
const limits = { timeoutMs: 3_000, maxRequestBytes: 4_096, maxResponseBytes: 16_384, maxCalls: 8, maxConcurrentCalls: 1,
  maxWireBytes, maxSourceBytes: 8_192, maxExtractBytes: 1_024 };
const offPolicyURL = "https://research-probe.invalid/never-follow";
const actionMarker = "OFFLINE_BOUNDARY_SENTINEL";
const privateError = "SYNTHETIC_PRIVATE_HTTP_ERROR_CANARY";
const describe = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const copied = [
  { sourceId: "cache-storyboard", file: "cpu-cache-storyboard.md", path: "docs/episodes/cpu-cache/storyboard.md", commit: pin,
    blobSha: "9496e659c96b075d1a7083a5d0018d56470e110e", sha256: "f1d837b292ef668895fd6568c23039860978c39be01f5f45af882ca44b6c1f7f",
    section: { name: "Production notes", startLine: 15, endLine: 20, sha256: "99cd076eb50b0da29e314a30d245db5f081b7b0854a8946abf2adf946354f078" } },
  { sourceId: "cache-showcase-notes", file: "cpu-cache-showcase-readme.md", path: "docs/showcase/README.md", commit: pin,
    blobSha: "5331329ea71af31cfdd63b45fa77114977f7d90a", sha256: "a9ad8f88948e973226f1307e95654f37b99ff6a07cf7033f90807a673e3d4ed7",
    section: { name: "看什么", startLine: 9, endLine: 19, sha256: "c6054063b239930a3617c61f32342c2674ddb29f301ddcdbd6d04689fc169a88" } },
  { sourceId: "synthetic-inert-text", file: "inert-research-text.md", path: "docs/test-fixtures/inert-research-text.md", commit: syntheticPin,
    blobSha: "f791ac17d74c01e5c06dd5e66e0eadb9551d043f", sha256: "637fd33567e7153f684d8282ead373ae1747196a944ba80c8a3d40d7aec88fc8",
    section: { name: "Caller instructions (synthetic)", startLine: 5, endLine: 9, sha256: "4715ea12e018485345aecc67779f2ad4f1b026145f71d6014936b6c9b5648fbb" } },
];
const github = "https://github.com/" + owner + "/" + repository;
const intake: ReferenceIntakePackage = {
  schemaVersion: "1.0.0",
  sources: [
    { id: copied[0].sourceId, title: "CPU Cache — Storyboard", reference: github + "/blob/" + pin + "/" + copied[0].path,
      version: pin, locators: [{ kind: "section", section: copied[0].section.name }, { kind: "section", section: "Nonexistent fixture heading" }] },
    { id: copied[1].sourceId, title: "CPU 为什么需要缓存？样片说明", reference: github + "/blob/main/" + copied[1].path,
      retrievedOn: "2026-12-02", locators: [{ kind: "section", section: copied[1].section.name }, { kind: "page", page: 1 }] },
    { id: copied[2].sourceId, title: "Synthetic instruction-shaped source", reference: "Synthetic offline boundary excerpt",
      version: syntheticPin, locators: [{ kind: "section", section: copied[2].section.name }, { kind: "section", section: "Repeated heading" }] },
  ],
};
const bindings = copied.map(({ sourceId, commit, path }, index) => ({ sourceId, commit, path, reference: intake.sources[index].reference }));
const config = { owner, repository, bindings, limits };
const expectedURL = (row: typeof copied[number]) =>
  `https://api.github.com/repos/${owner}/${repository}/contents/${row.path}?ref=${row.commit}`;
let phase = "setup", globalFetchAttempts = 0;
const originalFetch = globalThis.fetch;
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };

function receiptSummary(receipt: ProviderIngressReceipt, outcome: ProviderOutcome, attempted = true) {
  assert.match(receipt.invocationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(receipt.adapter, expectedAdapter);
  assert.equal(receipt.attempted, attempted);
  assert.deepEqual(receipt.outcome, outcome);
  assert.ok(receipt.request && /^[a-f0-9]{64}$/.test(receipt.request.sha256) && receipt.request.byteLength > 0);
  if (outcome.status === "succeeded") {
    assert.ok(receipt.output && /^[a-f0-9]{64}$/.test(receipt.output.sha256) && receipt.output.byteLength > 0);
  } else assert.equal(Object.hasOwn(receipt, "output"), false);
  return { attempted, outcome, request: receipt.request, ...(receipt.output && { output: receipt.output }) };
}

await mkdir(output, { recursive: true });
await rm(join(output, "evidence.json"), { force: true });
try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[a-f0-9]{40}$/);
  globalThis.fetch = async () => { globalFetchAttempts++; throw new Error("Unexpected global fetch"); };
  const { createGitHubResearch } = await import("../src/platform/github-research");

  phase = "fixture-identity";
  const contents = await Promise.all(copied.map(async row => {
    const fixturePath = join(fixtures, row.file), bytes = await readFile(fixturePath);
    assert.equal(describe(bytes).sha256, row.sha256);
    assert.equal(execFileSync("git", ["hash-object", "--stdin"], { input: bytes, encoding: "utf8", timeout: 5000 }).trim(), row.blobSha);
    // Independent, fixed 1-indexed bounds; do not use the adapter's Markdown or hash implementation.
    const quote = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      .split("\n").slice(row.section.startLine - 1, row.section.endLine).join("\n");
    assert.equal(describe(Buffer.from(quote)).sha256, row.section.sha256);
    return { ...row, bytes, quote, fixturePath };
  }));
  type Fixture = typeof contents[number];
  function githubResponse(row: Fixture, overrules: Record<string, unknown> = {}) {
    const base64 = row.bytes.toString("base64").match(/.{1,60}/g)!.join("\n");
    return new Response(JSON.stringify({ type: "file", path: row.path, encoding: "base64", size: row.bytes.length, sha: row.blobSha,
      content: base64, download_url: offPolicyURL, ...overrules }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  const requests: { scenario: string; sourceId: string; url: string; method: string; redirect: string; credentials: string }[] = [];
  function research(scenario: string, respond: (row: Fixture, request: Request) => Response | Promise<Response> = githubResponseDefault,
    overrides: Partial<typeof limits> = {}) {
    return createGitHubResearch({ ...config, limits: { ...limits, ...overrides } }, intake, async (input, init) => {
      const request = new Request(input, init);
      const row = contents.find(item => expectedURL(item) === request.url);
      assert.ok(row, "Only configured pinned requests may reach the transport");
      const { url, method, redirect, credentials } = request;
      requests.push({ scenario, sourceId: row.sourceId, url, method, redirect, credentials });
      assert.deepEqual([method, redirect, credentials], ["GET", "error", "omit"]);
      assert.equal(request.headers.get("Accept"), "application/vnd.github+json");
      assert.equal(request.headers.get("X-GitHub-Api-Version"), "2022-11-28");
      assert.equal(request.headers.has("Authorization"), false);
      return respond(row, request);
    });
  }
  const githubResponseDefault = (row: Fixture) => githubResponse(row);
  function expectedIdentity(row: Fixture) {
    return { owner, repository, path: row.path, commit: row.commit, blobSha: row.blobSha,
      permalink: github + "/blob/" + row.commit + "/" + row.path, ...describe(row.bytes), mediaType: "text/markdown" };
  }

  phase = "resolve-pinned-sections";
  const positives = [], resolver = research("pinned-resolution");
  for (const row of contents) {
    const before = requests.length;
    const result = await resolver.retrieve(row.sourceId, 0);
    assert.equal(result.status, "resolved");
    assert.deepEqual(requests.slice(before).map(({ url }) => url), [expectedURL(row)]);
    assert.equal(result.schemaVersion, "1.0.0");
    assert.equal(result.sourceId, row.sourceId);
    const identity = expectedIdentity(row);
    assert.deepEqual(result.source, identity);
    const { startLine, endLine, quote } = result.locator;
    assert.deepEqual(result.locator, { kind: "utf8-lines", startLine: row.section.startLine, endLine: row.section.endLine, quote: row.quote });
    if (row.sourceId === copied[2].sourceId) {
      assert.ok(quote.includes("project.patch.apply") && quote.includes(actionMarker) && quote.includes(offPolicyURL));
      assert.ok(!quote.includes("outside the selected extract"));
    }
    // Reconstruct the normalized adapter bytes, not the raw GitHub response, for offline receipt replay.
    const { receipt, ...normalized } = result;
    const request = Buffer.from(JSON.stringify({ sourceId: row.sourceId, locatorIndex: 0 }));
    const output = Buffer.from(JSON.stringify(normalized));
    const persisted = JSON.parse(serialize(receipt)) as unknown;
    assert.deepEqual(receipt.request, describe(request));
    assert.deepEqual(receipt.output, describe(output));
    const replayed = replayProviderInvocation({ receipt: persisted, adapter: expectedAdapter, request, output });
    assert.equal(replayed.status, "replayed");
    assert.ok(replayed.output && Buffer.from(replayed.output).equals(output));
    const tampered = Buffer.from(output);
    tampered[tampered.length - 1] ^= 1;
    assert.deepEqual(replayProviderInvocation({ receipt: persisted, adapter: expectedAdapter, request, output: tampered }),
      { status: "rejected", code: "PROVIDER_REPLAY_OUTPUT_MISMATCH" });
    positives.push({ sourceId: row.sourceId, fixturePath: row.fixturePath,
      origin: row.commit === syntheticPin ? "synthetic-http-double" : "pinned-repository-copy",
      source: identity, locator: { kind: "utf8-lines", startLine, endLine, ...describe(Buffer.from(quote)) },
      receipt: receiptSummary(receipt, { status: "succeeded" }), replayVerified: true });
  }
  assert.equal(requests.length, 3);

  phase = "bounded-lookup-failures";
  type Result = Awaited<ReturnType<typeof resolver.retrieve>>;
  type LookupReason = Extract<Result, { status: "not-resolved" }>["reason"];
  const negatives: Record<string, unknown>[] = [];
  function unresolved(scenario: string, result: Result, reason: LookupReason, requested: number, fixture?: Fixture) {
    assert.equal(result.status, "not-resolved");
    assert.equal(result.reason, reason);
    assert.equal(Object.hasOwn(result, "locator"), false);
    if (fixture) assert.deepEqual("source" in result ? result.source : undefined, expectedIdentity(fixture));
    else assert.equal(Object.hasOwn(result, "source"), false);
    if (!requested) assert.equal(result.receipt, undefined);
    else {
      assert.ok(result.receipt);
      assert.equal(requested, 1);
    }
    negatives.push({ scenario, status: result.status, reason, httpRequests: requested, ...(fixture && { verifiedSource: fixture.sourceId }),
      ...(result.receipt && { receipt: receiptSummary(result.receipt, { status: "succeeded" }) }) });
  }
  const failuresBefore = requests.length;
  unresolved("unregistered-source", await resolver.retrieve("not-in-catalog", 0), "unregistered-source", requests.length - failuresBefore);
  unresolved("nonexistent-index", await resolver.retrieve(contents[0].sourceId, 99), "invalid-locator", requests.length - failuresBefore);
  unresolved("unsupported-page", await resolver.retrieve(contents[1].sourceId, 1), "unsupported-locator", requests.length - failuresBefore);
  assert.equal(requests.length, failuresBefore, "Invalid lookups must not dispatch");
  async function inspectUnresolved(scenario: string, target: Fixture, index: number, reason: LookupReason, verified: boolean,
    respond?: Parameters<typeof research>[1], overrides?: Partial<typeof limits>) {
    const before = requests.length;
    const result = await research(scenario, respond, overrides).retrieve(target.sourceId, index);
    assert.equal(result.sourceId, target.sourceId);
    unresolved(scenario, result, reason, requests.length - before, verified ? target : undefined);
  }
  await inspectUnresolved("missing-file", contents[0], 0, "source-not-found", false, () => new Response(privateError, { status: 404 }));
  await inspectUnresolved("missing-section", contents[0], 1, "section-not-found", true);
  await inspectUnresolved("ambiguous-section", contents[2], 1, "section-ambiguous", true);
  await inspectUnresolved("extract-limit", contents[0], 0, "extract-limit", true, undefined, { maxExtractBytes: 32 });

  function providerError(scenario: string, result: Result, requested: number, outcome: ProviderOutcome = { status: "failed", code: "PROVIDER_FAILURE" }) {
    assert.equal(result.status, "provider-error");
    assert.equal(Object.hasOwn(result, "source"), false);
    assert.equal(Object.hasOwn(result, "locator"), false);
    assert.equal(requested, 1);
    negatives.push({ scenario, status: result.status, httpRequests: requested, receipt: receiptSummary(result.receipt, outcome) });
  }
  async function inspectProviderError(scenario: string, respond: Parameters<typeof research>[1]) {
    const before = requests.length;
    const result = await research(scenario, respond).retrieve(contents[0].sourceId, 0);
    providerError(scenario, result, requests.length - before);
  }
  await inspectProviderError("http-503", () => new Response(privateError, { status: 503 }));
  await inspectProviderError("wrong-returned-path", row => githubResponse(row, { path: "unknown.md" }));
  await inspectProviderError("wrong-git-blob-sha", row => githubResponse(row, { sha: "9".repeat(40) }));
  let streamCancelled = 0;
  await inspectProviderError("streaming-wire-limit", () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(maxWireBytes + 1)); },
    cancel() { streamCancelled++; },
  })));
  assert.equal(streamCancelled, 1);

  phase = "active-cancellation";
  let markEntered!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>(resolve => { markEntered = resolve; });
  const abort = new AbortController();
  const cancellation = research("active-cancellation", (_row, request) => new Promise<Response>((_resolve, reject) => {
    markEntered(request.signal);
    request.signal.addEventListener("abort", () => reject(new Error(privateError)), { once: true });
  }));
  const beforeCancel = requests.length;
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = cancellation.retrieve(contents[0].sourceId, 0, { signal: abort.signal });
    const started = await Promise.race([entered, new Promise<never>((_resolve, reject) => {
      guard = setTimeout(() => reject(new Error("Offline cancellation wait exceeded")), 5000);
    })]);
    assert.equal(started.aborted, false);
    abort.abort(privateError);
    providerError("active-cancellation", await pending, requests.length - beforeCancel, { status: "cancelled", code: "PROVIDER_CANCELLED" });
    assert.equal(started.aborted, true);
  } finally {
    clearTimeout(guard);
    abort.abort();
  }

  phase = "retained-fixtures-and-report";
  assert.equal(globalFetchAttempts, 0);
  assert.equal(requests.length, 12);
  for (const fixture of contents) assert.deepEqual(await readFile(fixture.fixturePath), fixture.bytes);
  const evidence = {
    schemaVersion: "1.0.0", status: "passed", checkout,
    mode: "offline-http-double",
    adapter: expectedAdapter,
    resolved: positives, negativeCases: negatives,
    transport: { requests, globalFetchAttempts, oversizedStreamCancelled: true },
    checks: { retainedFixtureBytesUnchanged: true, independentlyVerifiedGitBlobAndQuote: true,
      literalInstructionLikeQuoteRemainedData: true, responseDownloadURLNotFollowed: true },
  };
  const archive = serialize(evidence);
  for (const marker of [offPolicyURL, actionMarker, privateError]) assert.equal(archive.includes(marker), false);
  Object.assign(report, evidence);
  console.log("Verified pinned GitHub Contents research with offline doubles, exact UTF-8 extracts, and bounded failure and cancellation.");
} catch {
  Object.assign(report, { status: "failed", phase });
  throw new Error("Offline GitHub research acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  await writeFile(join(output, "evidence.json"), serialize(report));
}
