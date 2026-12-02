export type ReferenceIntakeLocator =
  | { kind: "page"; page: number; endPage?: number }
  | { kind: "section"; section: string };

/** One manually supplied reference. Its bibliographic identifier is data, not a fetch instruction. */
export type ReferenceIntakeSource = {
  id: string;
  title: string;
  reference: string;
  locators: ReferenceIntakeLocator[];
} & (
  | { version: string; retrievedOn?: string }
  | { version?: string; retrievedOn: string }
);

/** Standalone intake; it gives no source the status of verified editorial evidence. */
export interface ReferenceIntakePackage {
  schemaVersion: "1.0.0";
  sources: ReferenceIntakeSource[];
}

export type ReferenceIntakeDiagnosticCode =
  | "REFERENCE_SCHEMA_INVALID"
  | "REFERENCE_SOURCE_ID_REQUIRED"
  | "REFERENCE_SOURCE_ID_DUPLICATE"
  | "REFERENCE_REVISION_REQUIRED"
  | "REFERENCE_RETRIEVED_ON_INVALID"
  | "REFERENCE_PAGE_RANGE_INVALID";

export interface ReferenceIntakeDiagnostic {
  code: ReferenceIntakeDiagnosticCode;
  /** JSON Pointer to the invalid value or missing field. */
  path: string;
  message: string;
  /** JSON Pointer to the first occurrence of a duplicated ID, if applicable. */
  firstPath?: string;
}

export type ReferenceIntakeResult =
  | { ok: true; intake: ReferenceIntakePackage }
  | { ok: false; diagnostics: ReferenceIntakeDiagnostic[] };
