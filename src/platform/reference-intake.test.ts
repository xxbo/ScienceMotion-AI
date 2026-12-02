import assert from "node:assert/strict";
import test from "node:test";
import type { ReferenceIntakeDiagnostic } from "../contracts/reference-intake";
import { validateReferenceIntake } from "./reference-intake";

const source = (id: string) => ({
  id,
  title: "缓存观测方法",
  reference: "https://example.invalid/manual#测量",
  version: "第 2 版",
  locators: [{ kind: "section" as const, section: "第 3 节 · 读数 / 单位" }],
});

const pack = (...sources: unknown[]) => ({ schemaVersion: "1.0.0", sources });

function rejected(value: unknown) {
  const result = validateReferenceIntake(value);
  if (result.ok) assert.fail("Expected reference intake rejection");
  assert.ok(result.diagnostics.length > 0);
  for (const { message, path, firstPath } of result.diagnostics) {
    assert.ok(message.trim(), "Every diagnostic explains what to fix");
    for (const pointer of [path, firstPath]) {
      if (pointer !== undefined) assert.match(pointer, /^(?:\/(?:[^~/]|~[01])*)*$/u);
    }
  }
  return result.diagnostics;
}

function expectDiagnostic(diagnostics: readonly ReferenceIntakeDiagnostic[], code: ReferenceIntakeDiagnostic["code"], path: string) {
  const diagnostic = diagnostics.find(item => item.code === code && item.path === path);
  assert.ok(diagnostic, `Missing ${code} at ${JSON.stringify(path)}: ${JSON.stringify(diagnostics)}`);
  return diagnostic;
}

test("reference intake preserves exact Unicode metadata and accepts version, date or both", () => {
  const { version: _version, ...dateOnly } = source("dated");
  const input = {
    schemaVersion: "1.0.0",
    sources: [
      source("methods"),
      { ...dateOnly, reference: "doi:10.1000/offline-fixture", retrievedOn: "2024-02-29", locators: [
        { kind: "page", page: 1 }, { kind: "page", page: 3, endPage: 3 }, { kind: "page", page: 5, endPage: 9 },
      ] },
      { ...source("edited"), reference: "假想档案 · 第 2 卷", retrievedOn: "2000-02-29" },
    ],
  };
  const expected = structuredClone(input);
  const result = validateReferenceIntake(input);
  if (!result.ok) assert.fail(JSON.stringify(result.diagnostics));
  assert.deepEqual(result.intake, expected);
  input.sources[0].title = "Changed title";
  input.sources[0].locators[0] = { kind: "section", section: "Changed locator" };
  input.sources.pop();
  assert.deepEqual(result.intake, expected, "Validated intake must be detached from the input tree");
});

test("reference IDs are exact and case-sensitive; duplicates cite the first location", () => {
  const distinct = validateReferenceIntake(pack(source("Method-A"), source("method-a")));
  if (!distinct.ok) assert.fail(JSON.stringify(distinct.diagnostics));
  assert.deepEqual(distinct.intake.sources.map(({ id }) => id), ["Method-A", "method-a"]);

  const diagnostics = rejected(pack(source("Method-A"), source("method-a"), source("Method-A"), source("Method-A")));
  for (const index of [2, 3]) {
    assert.equal(expectDiagnostic(diagnostics, "REFERENCE_SOURCE_ID_DUPLICATE", `/sources/${index}/id`).firstPath, "/sources/0/id");
  }
});

test("omitted, empty and whitespace-only IDs point to the addressable ID field", () => {
  const { id: _id, ...withoutId } = source("omitted");
  const diagnostics = rejected(pack(withoutId, source(""), source(" \t\u3000 "), source("\u0085"), source("ok")));
  for (const index of [0, 1, 2, 3]) {
    expectDiagnostic(diagnostics, "REFERENCE_SOURCE_ID_REQUIRED", `/sources/${index}/id`);
  }
});

test("a source must record its revision and a supplied retrieval date must be a real calendar date", () => {
  const { version: _version, ...unversioned } = source("unversioned");
  const missing = rejected(pack(unversioned));
  expectDiagnostic(missing, "REFERENCE_REVISION_REQUIRED", "/sources/0");

  for (const retrievedOn of [
    "2024-2-09", "2024/02/09", "2024-02-09T00:00:00Z", "2024-02-09\n", "2024-13-01", "2024-00-01", "2024-01-00",
    "2024-04-31", "2023-02-29", "1900-02-29", "2100-02-29",
  ]) {
    // A valid version cannot excuse an explicitly supplied but impossible retrieval date.
    expectDiagnostic(rejected(pack({ ...source("dated"), retrievedOn })), "REFERENCE_RETRIEVED_ON_INVALID", "/sources/0/retrievedOn");
  }
});

test("malformed packages and locator variants cannot introduce unrelated fields or invalid page shapes", () => {
  expectDiagnostic(rejected(null), "REFERENCE_SCHEMA_INVALID", "");
  expectDiagnostic(rejected(pack({ ...source("a"), "authority/approve~now": true })),
    "REFERENCE_SCHEMA_INVALID", "/sources/0/authority~1approve~0now");

  const invalid: Array<[unknown, string]> = [
    [{ ...pack(source("a")), schemaVersion: "2.0.0" }, "/schemaVersion"],
    [{ ...pack(source("a")), selectedProvider: "unknown" }, ""],
    [pack(), "/sources"],
    [pack({ ...source("a"), approval: true }), "/sources/0"],
    [pack({ ...source("a"), locators: [] }), "/sources/0/locators"],
    [pack({ ...source("a"), locators: [{ kind: "page", page: 4, section: "Unexpected branch field" }] }), "/sources/0/locators/0"],
    [pack({ ...source("a"), locators: [{ kind: "section", section: "Reported results", page: 4 }] }), "/sources/0/locators/0"],
    [pack({ ...source("a"), locators: [{ kind: "page", page: 0 }] }), "/sources/0/locators/0"],
    [pack({ ...source("a"), locators: [{ kind: "page", page: 2.5 }] }), "/sources/0/locators/0"],
    [pack({ ...source("a"), locators: [{ kind: "page", page: Number.MAX_SAFE_INTEGER + 1 }] }), "/sources/0/locators/0"],
    [pack({ ...source("a"), locators: [{ kind: "page", endPage: 3 }] }), "/sources/0/locators/0"],
    [pack({ ...source("a"), locators: [{ kind: "url", target: "https://example.invalid/" }] }), "/sources/0/locators/0"],
  ];
  for (const [value, prefix] of invalid) {
    const diagnostics = rejected(value);
    assert.ok(diagnostics.some(({ code, path }) => code === "REFERENCE_SCHEMA_INVALID" &&
      (path === prefix || path.startsWith(`${prefix}/`))), JSON.stringify(diagnostics));
  }
});

test("reversed pages and independent malformed rows do not conceal repeatable duplicate diagnostics", () => {
  const input = pack(
    source("same"),
    null,
    { ...source("same"), title: false, retrievedOn: "2026-02-30", locators: [{ kind: "page", page: 8, endPage: 7 }] },
    source(" "),
    source("same"),
  );
  const diagnostics = rejected(input);
  expectDiagnostic(diagnostics, "REFERENCE_SCHEMA_INVALID", "/sources/1");
  expectDiagnostic(diagnostics, "REFERENCE_SCHEMA_INVALID", "/sources/2/title");
  assert.equal(expectDiagnostic(diagnostics, "REFERENCE_SOURCE_ID_DUPLICATE", "/sources/2/id").firstPath, "/sources/0/id");
  expectDiagnostic(diagnostics, "REFERENCE_RETRIEVED_ON_INVALID", "/sources/2/retrievedOn");
  expectDiagnostic(diagnostics, "REFERENCE_PAGE_RANGE_INVALID", "/sources/2/locators/0/endPage");
  expectDiagnostic(diagnostics, "REFERENCE_SOURCE_ID_REQUIRED", "/sources/3/id");
  assert.equal(expectDiagnostic(diagnostics, "REFERENCE_SOURCE_ID_DUPLICATE", "/sources/4/id").firstPath, "/sources/0/id");
  assert.deepEqual(rejected(structuredClone(input)), diagnostics);
});

test("unknown input rejects non-data properties and proxies without executing supplied code", () => {
  let invoked = 0;
  const accessor = Object.defineProperty(source("a"), "id", {
    enumerable: true,
    get() { invoked++; return "not ordinary JSON"; },
  });
  const proxy = new Proxy(source("b"), {
    ownKeys() { invoked++; throw new Error("The data gate must not execute the proxy"); },
  });
  expectDiagnostic(rejected(pack(accessor)), "REFERENCE_SCHEMA_INVALID", "/sources/0/id");
  expectDiagnostic(rejected(pack(proxy)), "REFERENCE_SCHEMA_INVALID", "/sources/0");
  assert.equal(invoked, 0);
});
