export type EditorialSourceMediaType = "text/plain" | "text/markdown" | "application/json" | "text/csv";
export type EditorialJsonScalar = string | number | boolean | null;

/** One immutable source capture, linked by source ID to an entry in the Episode. */
export interface EditorialSourceCapture {
  sourceId: string;
  /** The SHA-256 artifact identity for the exact captured bytes. */
  artifactId: `sha256:${string}`;
  byteLength: number;
  mediaType: EditorialSourceMediaType;
}

export type EditorialLocator =
  /** One-based, inclusive line range in UTF-8 source text. */
  | { kind: "utf8-lines"; startLine: number; endLine: number; quote: string }
  /** An RFC 6901 JSON Pointer and the expected scalar at that location. */
  | { kind: "json-pointer"; pointer: string; expected: EditorialJsonScalar };

export interface EditorialCitation {
  id: string;
  sourceId: string;
  locator: EditorialLocator;
}

/** A recorded decision, not authenticated reviewer identity or verification of scientific truth. */
export type EditorialClaimReview =
  | { status: "pending" }
  | { status: "approved" | "rejected"; reviewerId: string; reviewedAt: string; bindingHash: string; note: string };

export type EditorialClaimEvidence =
  | { claimId: string; kind: "factual"; citationIds: string[]; review: EditorialClaimReview }
  | { claimId: string; kind: "illustrative"; citationIds: []; disclosure: string; review: EditorialClaimReview };

/** Optional, versioned upstream companion. It does not change the Episode or Project Graph contracts. */
export interface EditorialEvidencePackage {
  schemaVersion: "1.0.0";
  episode: { id: string; contentHash: string };
  sources: EditorialSourceCapture[];
  citations: EditorialCitation[];
  claims: EditorialClaimEvidence[];
}
