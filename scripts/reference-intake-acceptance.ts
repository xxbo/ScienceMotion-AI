import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EpisodePackage } from "../src/contracts/episode";
import type { ReferenceIntakeDiagnostic } from "../src/contracts/reference-intake";

const fixturePath = "scripts/fixtures/p3-2-a/reference-intake.json";
const legacyPath = "episodes/cpu-cache/episode.json";
const output = resolve("out/reference-intake-evidence");
const pointerForDuplicate = "/sources/1/id", pointerForFirst = "/sources/0/id";
const digest = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const readJson = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

function node(...args: string[]) {
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(run.error, undefined, "Offline subprocess did not complete");
  return run;
}
function validateLegacy() {
  const run = node("scripts/validate-episode.mjs", legacyPath);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /Schema and cross-reference validation passed/);
  return run.stdout;
}

let phase = "setup", fetchAttempts = 0;
const originalFetch = globalThis.fetch;
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };
await mkdir(output, { recursive: true });
await rm(join(output, "evidence.json"), { force: true });
const temporary = await mkdtemp(join(tmpdir(), "sciencemotion-reference-intake-"));
try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[a-f0-9]{40}$/);
  globalThis.fetch = async () => {
    fetchAttempts++;
    throw new Error("Offline reference intake must not fetch");
  };
  const { validateReferenceIntake } = await import("../src/platform/reference-intake");

  phase = "fixture-and-legacy";
  const [fixtureBytes, legacyBytes] = await Promise.all([readFile(fixturePath), readFile(legacyPath)]);
  const originalEpisode = validateLegacy();
  const episode = readJson(legacyBytes) as EpisodePackage;
  assert.equal(episode.episode.id, "cpu-cache-intro-zh");
  const raw = readJson(fixtureBytes), original = structuredClone(raw);
  const accepted = validateReferenceIntake(raw);
  assert.equal(accepted.ok, true, "Manually supplied reference catalogue must be accepted");
  assert.deepEqual(raw, original, "Validation must not change the input");
  const catalog = accepted.intake;
  assert.deepEqual(catalog, original, "The accepted records keep their original values and order");
  const orderedSourceIds = ["cache-storyboard", "cache-showcase-notes", "synthetic-workshop-booklet"];
  assert.deepEqual(catalog.sources.map(({ id }) => id), orderedSourceIds);
  const sources = catalog.sources.map(({ id, version, retrievedOn, locators }) => {
    const revision = version !== undefined ? (retrievedOn !== undefined ? "both" : "version-only") : "date-only";
    return { id, revision, ...(version !== undefined && { version }), ...(retrievedOn !== undefined && { retrievedOn }), locators };
  });
  assert.deepEqual(sources.map(({ revision }) => revision), ["version-only", "date-only", "both"]);
  assert.deepEqual(sources.map(({ locators }) => locators.map(({ kind }) => kind)), [
    ["section"], ["section", "section"], ["page", "page", "section"],
  ]);

  phase = "validation-diagnostics";
  type Diagnostic = Pick<ReferenceIntakeDiagnostic, "code" | "path" | "firstPath">;
  const cases: { scenario: string; diagnostics: Diagnostic[] }[] = [];
  const replace = (index: number, source: unknown) => ({ ...catalog,
    sources: catalog.sources.map((row, i) => i === index ? source : row) });
  function reject(scenario: string, input: unknown, expected: Diagnostic[]) {
    const before = structuredClone(input);
    const result = validateReferenceIntake(input);
    assert.equal(result.ok, false, `Expected rejection for ${scenario}`);
    assert.deepEqual(input, before, "Invalid source records must not be changed");
    assert.deepEqual(validateReferenceIntake(structuredClone(input)), result, "Diagnostics must be deterministic");
    const diagnostics = result.diagnostics.map(({ code, path, firstPath }) => ({
      code, path, ...(firstPath !== undefined && { firstPath }),
    }));
    assert.deepEqual(diagnostics, expected);
    assert.ok(result.diagnostics.every(({ message }) => message.trim().length > 0));
    cases.push({ scenario, diagnostics });
  }
  const [first, second, third] = catalog.sources;
  const { id: _missingId, ...withoutId } = second;
  const { version: _missingVersion, retrievedOn: _missingDate, ...withoutRevision } = third;
  const duplicate = replace(1, { ...second, id: first.id });
  const duplicateDiagnostic = { code: "REFERENCE_SOURCE_ID_DUPLICATE", path: pointerForDuplicate, firstPath: pointerForFirst } as const;
  reject("missing-source-id", replace(1, withoutId), [{ code: "REFERENCE_SOURCE_ID_REQUIRED", path: pointerForDuplicate }]);
  reject("blank-source-id", replace(1, { ...second, id: " \t\n" }), [
    { code: "REFERENCE_SOURCE_ID_REQUIRED", path: pointerForDuplicate },
  ]);
  reject("duplicate-source-id", duplicate, [duplicateDiagnostic]);
  reject("missing-version-and-retrieval-date", replace(2, withoutRevision), [
    { code: "REFERENCE_REVISION_REQUIRED", path: "/sources/2" },
  ]);
  reject("nonleap-february-29", replace(1, { ...second, retrievedOn: "2025-02-29" }), [
    { code: "REFERENCE_RETRIEVED_ON_INVALID", path: "/sources/1/retrievedOn" },
  ]);
  reject("impossible-date-despite-version", replace(2, { ...third, retrievedOn: "2026-04-31" }), [
    { code: "REFERENCE_RETRIEVED_ON_INVALID", path: "/sources/2/retrievedOn" },
  ]);
  reject("reversed-page-range", replace(2, { ...third,
    locators: [third.locators[0], { kind: "page", page: 12, endPage: 9 }, third.locators[2]] }), [
    { code: "REFERENCE_PAGE_RANGE_INVALID", path: "/sources/2/locators/1/endPage" },
  ]);
  reject("non-string-reference", replace(0, { ...first, reference: null }), [
    { code: "REFERENCE_SCHEMA_INVALID", path: "/sources/0/reference" },
  ]);
  reject("missing-locators", replace(0, { ...first, locators: [] }), [
    { code: "REFERENCE_SCHEMA_INVALID", path: "/sources/0/locators" },
  ]);

  phase = "cli-and-compatibility";
  const invalidPath = join(temporary, "duplicate-reference.json");
  await writeFile(invalidPath, serialize(duplicate), { mode: 0o600 });
  const validator = ["--import", "tsx", "scripts/validate-reference-intake.ts"];
  const validCli = node(...validator, fixturePath);
  const invalidCli = node(...validator, invalidPath);
  assert.equal(validCli.status, 0);
  assert.match(validCli.stdout, /Valid reference intake.*\b3\b/);
  assert.equal(invalidCli.status, 1);
  assert.match(invalidCli.stderr, /REFERENCE_SOURCE_ID_DUPLICATE \/sources\/1\/id\b/);
  assert.ok(invalidCli.stderr.includes(pointerForFirst));
  assert.equal(validateLegacy(), originalEpisode);
  assert.deepEqual(await readFile(legacyPath), legacyBytes);
  assert.deepEqual(await readFile(fixturePath), fixtureBytes);
  assert.equal(fetchAttempts, 0);

  Object.assign(report, {
    status: "passed", checkout,
    fixture: { path: fixturePath, ...digest(fixtureBytes), sourceCount: sources.length, orderedSourceIds, sources, unchanged: true },
    validation: { deterministicDiagnostics: true, cases },
    cli: { validExitCode: validCli.status, invalidExitCode: invalidCli.status, duplicate: duplicateDiagnostic },
    legacyEpisode: { id: episode.episode.id, path: legacyPath, ...digest(legacyBytes), validatedBeforeAndAfter: true },
    fetchAttempts,
  });
  console.log("Verified offline manual reference intake, ordered locators, deterministic diagnostics, and unchanged legacy Episode validation.");
} catch {
  Object.assign(report, { status: "failed", phase });
  throw new Error("Reference intake acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  try { await writeFile(join(output, "evidence.json"), serialize(report)); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}
