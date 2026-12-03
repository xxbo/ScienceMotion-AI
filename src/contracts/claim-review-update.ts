import type { ClaimReviewDependents } from "./claim-review";
import type { EditorialClaimReview, EditorialSourceCapture } from "./editorial-evidence";
import type { EpisodePackage } from "./episode";

/** Inputs needed to independently verify one side of a claim-review comparison. */
export interface ClaimReviewRevisionInput {
  episode: EpisodePackage;
  evidence: unknown;
  sourceBytes: ReadonlyMap<string, Uint8Array>;
  review: unknown;
}

interface SourceState {
  metadataHash: string;
  capture?: EditorialSourceCapture;
}

export interface ClaimReviewSourceChange {
  sourceId: string;
  change: "added" | "removed" | "changed";
  before?: SourceState;
  after?: SourceState;
}

interface ClaimState {
  bindingHash: string;
  reviewStatus: EditorialClaimReview["status"];
  dependents: ClaimReviewDependents;
}

export interface ClaimReviewImpact {
  claimId: string;
  change: "added" | "removed" | "binding-changed" | "dependencies-changed";
  before?: ClaimState;
  after?: ClaimState;
  previousDecisionNoLongerApplies: boolean;
}

/** A comparison report, not an operation that updates a review or grants approval. */
export interface ClaimReviewUpdateReport {
  schemaVersion: "1.0.0";
  episodeId: string;
  beforeContentHash: string;
  afterContentHash: string;
  changedSources: ClaimReviewSourceChange[];
  affectedClaims: ClaimReviewImpact[];
  affectedDependents: ClaimReviewDependents;
  /** Same claim binding and exact approved decision in both independently verified revisions. */
  retainedApprovalIds: string[];
}
