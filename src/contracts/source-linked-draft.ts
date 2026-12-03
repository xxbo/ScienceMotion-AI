import type { ClaimReviewTrace, VerifiedClaimReview } from "./claim-review";
import type { EpisodePackage } from "./episode";

type SourceDraftKind = "factual" | "illustrative";

/** A model candidate. Array order expresses the proposed narration and shot sequence. */
export interface SourceLinkedDraftProposal {
  schemaVersion: "1.0.0";
  narration: Array<{ id: string; kind: SourceDraftKind; text: string; claimIds: string[] }>;
  shots: Array<{ id: string; kind: SourceDraftKind; intent: string; narrationIds: string[]; claimIds: string[] }>;
}

export interface SourceDraftRequest {
  brief: string;
  claimIds: readonly string[];
  episode: EpisodePackage;
  evidence: unknown;
  sourceBytes: ReadonlyMap<string, Uint8Array>;
  review: unknown;
}

export type SourceDraftClaim = Pick<ClaimReviewTrace,
  "statement" | "confidence" | "caveats" | "value" | "unit" | "claimId" | "bindingHash"> & (
  | { kind: "factual"; scope: string }
  | { kind: "illustrative"; disclosure: string }
);

/** A validated proposal with evidence bindings attached by the host, not an approved draft. */
export type SourceLinkedDraft = SourceLinkedDraftProposal & {
  status: "draft";
  episode: VerifiedClaimReview["episode"];
  claims: SourceDraftClaim[];
};

export interface SourceDraftGenerator {
  draft(input: SourceDraftRequest, signal?: AbortSignal): Promise<SourceLinkedDraft>;
}
