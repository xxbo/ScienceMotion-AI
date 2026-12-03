import type { EditorialClaimReview, EditorialLocator, EditorialSourceCapture } from "./editorial-evidence";
import type { EpisodePackage } from "./episode";

export interface ClaimReviewCitation {
  citationId: string;
  relation: "supports" | "contradicts" | "context";
}

export type ClaimReviewEntry =
  | { claimId: string; kind: "factual"; scope: string; citations: ClaimReviewCitation[]; review: EditorialClaimReview }
  /** The disclosure remains in the matching editorial evidence record. */
  | { claimId: string; kind: "illustrative"; review: EditorialClaimReview };

/** Optional interpretation and review of an Episode's existing editorial evidence. */
export interface ClaimReviewPackage {
  schemaVersion: "1.0.0";
  episode: { id: string; contentHash: string };
  claims: ClaimReviewEntry[];
}

export type ClaimEvidenceState = "supported" | "unconfirmed" | "conflicting" | "illustrative";

export interface ClaimReviewDependents {
  narrationIds: string[];
  shotIds: string[];
  captionIds: string[];
}

export interface ClaimReviewVerifiedCitation extends ClaimReviewCitation {
  sourceId: string;
  locator: EditorialLocator;
  capture: EditorialSourceCapture;
}

type ClaimReviewTraceBase = Pick<EpisodePackage["claims"][number], "statement" | "confidence" | "caveats" | "value" | "unit"> & {
  claimId: string;
  review: EditorialClaimReview;
  bindingHash: string;
  dependents: ClaimReviewDependents;
};

export type ClaimReviewTrace = ClaimReviewTraceBase & (
  | { kind: "factual"; scope: string; evidenceState: Exclude<ClaimEvidenceState, "illustrative">; citations: ClaimReviewVerifiedCitation[] }
  | { kind: "illustrative"; disclosure: string; evidenceState: "illustrative"; citations: [] }
);

export interface VerifiedClaimReview {
  schemaVersion: "1.0.0";
  episode: ClaimReviewPackage["episode"];
  claims: ClaimReviewTrace[];
  summary: {
    evidence: Record<ClaimEvidenceState, number>;
    reviews: Record<EditorialClaimReview["status"], number>;
  };
}
