import { types } from "node:util";
import Ajv, { type ErrorObject } from "ajv";
import schema from "../../schemas/reference-intake.schema.json";
import type { ReferenceIntakeDiagnostic, ReferenceIntakePackage, ReferenceIntakeResult } from "../contracts/reference-intake";

const validate = new Ajv({ allErrors: true, strict: true, ownProperties: true }).compile<ReferenceIntakePackage>(schema);
const at = (parent: string, key: string | number) => parent + "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1");
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

class NonJsonValue extends Error {
  constructor(readonly path: string) { super("Expected an ordinary JSON value"); }
}

// Snapshot parsed data. Do not execute user-supplied accessors or preserve hidden object metadata.
function copyInput(value: unknown, path = "", level = 0): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) return value;
  // The deepest record in the contract is a locator object at level 4.
  if (typeof value !== "object" || level > 4 || types.isProxy(value)) throw new NonJsonValue(path);
  const read = (key: string) => {
    const childPath = at(path, key);
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new NonJsonValue(childPath);
    return copyInput(property.value, childPath, level + 1);
  };
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1) throw new NonJsonValue(path);
    return Array.from({ length: value.length }, (_, index) => read(String(index)));
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new NonJsonValue(path);
  return Object.fromEntries(Reflect.ownKeys(value).map(key => {
    if (typeof key !== "string") throw new NonJsonValue(path);
    return [key, read(key)];
  }));
}

function calendarDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.length !== 10) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function checkSources(input: unknown): ReferenceIntakeDiagnostic[] {
  const sources = record(input)?.sources;
  if (!Array.isArray(sources)) return [];
  const issues: ReferenceIntakeDiagnostic[] = [], ids = new Map<string, string>();
  sources.forEach((candidate, index) => {
    const source = record(candidate);
    if (!source) return;
    const path = "/sources/" + index, idPath = at(path, "id");
    const id = own(source, "id");
    if (id === undefined || (typeof id === "string" && !/[^\s\u0085]/.test(id))) {
      issues.push({ code: "REFERENCE_SOURCE_ID_REQUIRED", path: idPath, message: "Supply a nonblank source ID." });
    } else if (typeof id === "string" && !/[\s\u0085]/.test(id)) {
      const firstPath = ids.get(id);
      if (firstPath) {
        issues.push({ code: "REFERENCE_SOURCE_ID_DUPLICATE", path: idPath, firstPath,
          message: "Use a different source ID or consolidate this entry with the first occurrence." });
      } else ids.set(id, idPath);
    }

    if (!Object.hasOwn(source, "version") && !Object.hasOwn(source, "retrievedOn")) {
      issues.push({ code: "REFERENCE_REVISION_REQUIRED", path, message: "Supply a version or a retrieval date." });
    }
    if (Object.hasOwn(source, "retrievedOn") && !calendarDate(source.retrievedOn)) {
      issues.push({ code: "REFERENCE_RETRIEVED_ON_INVALID", path: at(path, "retrievedOn"),
        message: "Use a valid calendar date in YYYY-MM-DD form." });
    }
    if (Array.isArray(source.locators)) {
      source.locators.forEach((value, locatorIndex) => {
        const locator = record(value);
        if (locator?.kind === "page" && positiveInteger(locator.page) && positiveInteger(locator.endPage) && locator.endPage < locator.page) {
          issues.push({ code: "REFERENCE_PAGE_RANGE_INVALID", path: at(path + "/locators/" + locatorIndex, "endPage"),
            message: "The last page must not precede the first page." });
        }
      });
    }
  });
  return issues;
}

const own = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function schemaIssue(error: ErrorObject): ReferenceIntakeDiagnostic {
  const field = error.keyword === "required" ? error.params.missingProperty :
    error.keyword === "additionalProperties" ? error.params.additionalProperty : undefined;
  const path = typeof field === "string" ? at(error.instancePath, field) : error.instancePath;
  const description = error.keyword === "required" ? "Supply this field." :
    error.keyword === "additionalProperties" ? "Remove this field from the intake record." :
    error.keyword === "false schema" ? "Remove this field for the selected locator kind." :
    error.keyword === "enum" ? "Use one of these values: " + error.params.allowedValues.join(", ") + "." :
    "Expected valid intake data. " + (error.message ?? "Check this field against the intake schema.");
  return { code: "REFERENCE_SCHEMA_INVALID", path, message: description };
}

/** Validate a manual reference catalogue. It is metadata, not a retrieval or evidence-verification request. */
export function validateReferenceIntake(value: unknown): ReferenceIntakeResult {
  let input: unknown;
  try { input = copyInput(value); }
  catch (error) {
    return { ok: false, diagnostics: [{ code: "REFERENCE_SCHEMA_INVALID", path: error instanceof NonJsonValue ? error.path : "",
      message: "Supply an ordinary JSON value at this location." }] };
  }
  const issues = checkSources(input);
  if (validate(input)) return issues.length ? { ok: false, diagnostics: issues } : { ok: true, intake: input };

  const specificPaths = new Set(issues.filter(item =>
    item.code === "REFERENCE_SOURCE_ID_REQUIRED" || item.code === "REFERENCE_RETRIEVED_ON_INVALID").map(item => item.path));
  const missingRevisionPaths = new Set(issues.filter(item => item.code === "REFERENCE_REVISION_REQUIRED").map(item => item.path));
  for (const error of validate.errors ?? []) {
    if (error.keyword === "if") continue; // A more specific error from the selected locator branch already explains the failure.
    if (missingRevisionPaths.has(error.instancePath) && (error.keyword === "anyOf" ||
        (error.keyword === "required" && ["version", "retrievedOn"].includes(error.params.missingProperty)))) continue;
    const issue = schemaIssue(error);
    if (!specificPaths.has(issue.path)) issues.push(issue);
  }
  return { ok: false, diagnostics: issues };
}
