import { createHash } from "node:crypto";
import { types } from "node:util";
import Ajv from "ajv";
import schema from "../../schemas/claim-review.schema.json";
import type {
  ClaimReviewDependents, ClaimReviewEntry, ClaimReviewPackage, ClaimReviewTrace, ClaimReviewVerifiedCitation, VerifiedClaimReview,
} from "../contracts/claim-review";
import type { ClaimReviewImpact, ClaimReviewRevisionInput, ClaimReviewSourceChange, ClaimReviewUpdateReport } from "../contracts/claim-review-update";
import type { EditorialEvidencePackage, EditorialSourceCapture } from "../contracts/editorial-evidence";
import type { EpisodePackage } from "../contracts/episode";
import { EditorialEvidenceError, hashEditorialClaimBinding, verifyEditorialEvidence } from "./editorial-evidence";

type Diagnostic = "CLAIM_REVIEW_SCHEMA_INVALID" | "CLAIM_REVIEW_EPISODE_MISMATCH" | "CLAIM_REVIEW_REFERENCE_INVALID" |
  "CLAIM_REVIEW_CLASSIFICATION_MISMATCH" | "CLAIM_REVIEW_APPROVAL_INVALID" | "CLAIM_REVIEW_DECISION_INVALID" | "CLAIM_REVIEW_STALE" |
  "CLAIM_REVIEW_UPDATE_EPISODE_MISMATCH";

export class ClaimReviewError extends Error {
  constructor(readonly code: Diagnostic, message: string) { super(message); this.name = "ClaimReviewError"; }
}

const validate = new Ajv({ strict: true, ownProperties: true }).compile<ClaimReviewPackage>(schema);

function requireReview(condition: unknown, code: Diagnostic, message: string): asserts condition {
  if (!condition) throw new ClaimReviewError(code, message);
}

/** Snapshot the two companion documents without invoking accessors or accepting hidden data. */
function copyCompanion(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) return value;
  // The deepest shape in either companion is a citation assessment, four levels below the root.
  if (typeof value !== "object" || depth > 4 || types.isProxy(value)) throw new Error("Expected JSON data");
  const read = (key: string) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) throw new Error("Expected JSON data");
    return copyCompanion(field.value, depth + 1);
  };
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1) throw new Error("Expected a dense JSON array");
    return Array.from({ length: value.length }, (_, index) => read(String(index)));
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Expected a plain JSON object");
  return Object.fromEntries(Reflect.ownKeys(value).map(key => {
    if (typeof key !== "string") throw new Error("Expected a JSON object key");
    return [key, read(key)];
  }));
}

function index<T>(items: readonly T[], identity: (item: T) => string, label: string) {
  const rows = new Map<string, T>();
  for (const item of items) {
    const id = identity(item);
    requireReview(id.trim() && !rows.has(id), "CLAIM_REVIEW_REFERENCE_INVALID", "Expected unique " + label + " IDs");
    rows.set(id, item);
  }
  return rows;
}

function traceDependents(episode: EpisodePackage) {
  const dependents = new Map<string, ClaimReviewDependents>(episode.claims.map(
    claim => [claim.id, { narrationIds: [], shotIds: [], captionIds: [] }]));
  const narrations = index(episode.narration, row => row.id, "narration");
  const shots = index(episode.shots, row => row.id, "shot");
  const captions = index(episode.captions, row => row.id, "caption");

  for (const row of narrations.values()) {
    for (const claimId of row.claimIds) {
      const linked = dependents.get(claimId);
      requireReview(linked, "CLAIM_REVIEW_REFERENCE_INVALID", "Narration refers to an unknown claim: " + row.id);
      linked.narrationIds.push(row.id);
    }
  }
  for (const row of shots.values()) {
    const linkedClaims = new Set<string>();
    for (const narrationId of row.narrationIds) {
      const linked = narrations.get(narrationId);
      requireReview(linked, "CLAIM_REVIEW_REFERENCE_INVALID", "Shot refers to unknown narration: " + row.id);
      for (const claimId of linked.claimIds) linkedClaims.add(claimId);
    }
    for (const claimId of linkedClaims) dependents.get(claimId)!.shotIds.push(row.id);
  }
  for (const row of captions.values()) {
    const linked = narrations.get(row.narrationId);
    requireReview(linked, "CLAIM_REVIEW_REFERENCE_INVALID", "Caption refers to unknown narration: " + row.id);
    for (const claimId of linked.claimIds) dependents.get(claimId)!.captionIds.push(row.id);
  }
  return dependents;
}

function binding(upstreamHash: string, entry: ClaimReviewEntry): string {
  const assessment = entry.kind === "factual" ? [
    entry.scope,
    [...entry.citations].sort((a, b) => a.citationId < b.citationId ? -1 : a.citationId > b.citationId ? 1 : 0)
      .map(({ citationId, relation }) => [citationId, relation]),
  ] : null;
  return createHash("sha256").update(JSON.stringify(["sciencemotion/claim-review/v1", upstreamHash, entry.kind, assessment])).digest("hex");
}

/** Build the fingerprint for an explicit decision. This does not validate or record approval. */
export function hashClaimReviewBinding(episode: EpisodePackage, evidence: EditorialEvidencePackage, entry: ClaimReviewEntry): string {
  return binding(hashEditorialClaimBinding(episode, evidence, entry.claimId), entry);
}

function validReviewTime(text: string): boolean {
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return false;
  const exact = text.replace(/(?:\.(\d+))?Z$/, (_all, fraction?: string) => "." + (fraction ?? "").padEnd(3, "0") + "Z");
  return date.toISOString() === exact;
}

/** Verify scoped decisions and derive dependency links. No factual judgment, authorization or write action. */
export function verifyClaimReview(episode: EpisodePackage, evidence: unknown, sourceBytes: ReadonlyMap<string, Uint8Array>,
  reviewInput: unknown): VerifiedClaimReview {
  return verifyRevision({ episode, evidence, sourceBytes, review: reviewInput }).result;
}

function verifyRevision({ episode, evidence, sourceBytes, review: reviewInput }: ClaimReviewRevisionInput):
  { result: VerifiedClaimReview; captures: EditorialSourceCapture[] } {
  let originalEvidence: unknown, value: unknown;
  try { originalEvidence = copyCompanion(evidence); }
  catch { throw new EditorialEvidenceError("EDITORIAL_SCHEMA_INVALID", "Editorial evidence must be ordinary JSON data"); }
  const verified = verifyEditorialEvidence(episode, originalEvidence, sourceBytes);
  try { value = copyCompanion(reviewInput); }
  catch { throw new ClaimReviewError("CLAIM_REVIEW_SCHEMA_INVALID", "Scoped claim review must be ordinary JSON data"); }
  requireReview(validate(value), "CLAIM_REVIEW_SCHEMA_INVALID", "Invalid scoped claim review companion");
  requireReview(value.episode.id === verified.episode.id && value.episode.contentHash === verified.episode.contentHash,
    "CLAIM_REVIEW_EPISODE_MISMATCH", "Claim review belongs to another Episode revision");

  const authored = index(value.claims, row => row.claimId, "scoped review claim");
  const upstream = index(verified.claims, row => row.claimId, "verified claim");
  // The upstream verifier already validated the companion schema, including illustrative disclosures.
  const original = index((originalEvidence as EditorialEvidencePackage).claims, row => row.claimId, "editorial claim");
  const claims = index(episode.claims, row => row.id, "Episode claim");
  const captures = index(verified.sources, row => row.sourceId, "verified source");
  const citations = index(verified.citations, row => row.id, "verified citation");
  const dependents = traceDependents(episode);
  requireReview(authored.size === claims.size, "CLAIM_REVIEW_REFERENCE_INVALID", "Expected one scoped review row for every Episode claim");

  const summary: VerifiedClaimReview["summary"] = {
    evidence: { supported: 0, unconfirmed: 0, conflicting: 0, illustrative: 0 },
    reviews: { pending: 0, approved: 0, rejected: 0 },
  };

  const traces: ClaimReviewTrace[] = value.claims.map(entry => {
    const { claimId, kind, review } = entry, claim = claims.get(claimId), base = upstream.get(claimId), record = original.get(claimId);
    requireReview(claim && base && record, "CLAIM_REVIEW_REFERENCE_INVALID", "Scoped review refers to an unknown claim: " + claimId);
    requireReview(kind === base.kind && kind === record.kind, "CLAIM_REVIEW_CLASSIFICATION_MISMATCH",
      "Claim kind does not match the editorial evidence: " + claimId);
    const bindingHash = binding(base.bindingHash, entry);
    if (review.status !== "pending") {
      requireReview(validReviewTime(review.reviewedAt), "CLAIM_REVIEW_DECISION_INVALID", "Invalid UTC review time: " + claimId);
      requireReview(review.bindingHash === bindingHash, "CLAIM_REVIEW_STALE", "Decision is not bound to the current scoped claim: " + claimId);
    }
    const common = {
      claimId, statement: claim.statement, confidence: claim.confidence, caveats: [...claim.caveats],
      ...(claim.value !== undefined ? { value: claim.value } : {}), ...(claim.unit !== undefined ? { unit: claim.unit } : {}),
      review: { ...review }, bindingHash, dependents: dependents.get(claimId)!,
    };
    let trace: ClaimReviewTrace;
    if (entry.kind === "illustrative" && record.kind === "illustrative") {
      trace = { ...common, kind: "illustrative", disclosure: record.disclosure, evidenceState: "illustrative", citations: [] };
    } else {
      requireReview(entry.kind === "factual", "CLAIM_REVIEW_CLASSIFICATION_MISMATCH", "Expected a factual review: " + claimId);
      const expected = new Set(base.citationIds), seen = new Set<string>(), supporting = new Set<string>();
      let contradicted = false;
      const assessment: ClaimReviewVerifiedCitation[] = entry.citations.map(({ citationId, relation }) => {
        const citation = citations.get(citationId);
        requireReview(citation && expected.has(citationId) && !seen.has(citationId),
          "CLAIM_REVIEW_REFERENCE_INVALID", "Assess each linked citation once for claim " + claimId + ": " + citationId);
        seen.add(citationId);
        if (relation === "supports") supporting.add(citation.sourceId);
        if (relation === "contradicts") contradicted = true;
        return { citationId, relation, sourceId: citation.sourceId, locator: { ...citation.locator },
          capture: { ...captures.get(citation.sourceId)! } };
      });
      requireReview(seen.size === expected.size, "CLAIM_REVIEW_REFERENCE_INVALID", "An assessment is missing for claim: " + claimId);
      const evidenceState = contradicted ? "conflicting" :
        supporting.size > 0 && claim.sourceIds.every(id => supporting.has(id)) ? "supported" : "unconfirmed";
      requireReview(review.status !== "approved" || evidenceState === "supported", "CLAIM_REVIEW_APPROVAL_INVALID",
        "A factual approval needs supporting citations for every declared source and no contradiction: " + claimId);
      trace = { ...common, kind: "factual", scope: entry.scope, evidenceState, citations: assessment };
    }
    summary.evidence[trace.evidenceState]++;
    summary.reviews[review.status]++;
    return trace;
  });
  return { result: { schemaVersion: "1.0.0", episode: { ...verified.episode }, claims: traces, summary }, captures: verified.sources };
}

const dependencyFields = ["narrationIds", "shotIds", "captionIds"] as const;
const sortedIds = (ids: Iterable<string>) => [...new Set(ids)].sort();

function sameDependents(before: ClaimReviewDependents, after: ClaimReviewDependents): boolean {
  return dependencyFields.every(key => {
    const ids = new Set(after[key]);
    return before[key].length === ids.size && before[key].every(id => ids.has(id));
  });
}

function claimState(row: ClaimReviewTrace) {
  const { narrationIds, shotIds, captionIds } = row.dependents;
  return { bindingHash: row.bindingHash, reviewStatus: row.review.status,
    dependents: { narrationIds: sortedIds(narrationIds), shotIds: sortedIds(shotIds), captionIds: sortedIds(captionIds) } };
}

function sourceStates(episode: EpisodePackage, captures: EditorialSourceCapture[]) {
  const byId = new Map(captures.map(capture => [capture.sourceId, capture]));
  return new Map(episode.sources.map(source => {
    const metadata = Object.fromEntries(Object.entries(source).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const metadataHash = createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
    const capture = byId.get(source.id);
    return [source.id, { metadataHash, ...(capture && { capture }) }] as const;
  }));
}

/** Compare two independently verified revisions. The report never carries, revokes or creates a decision. */
export function compareClaimReviewRevisions(before: ClaimReviewRevisionInput, after: ClaimReviewRevisionInput): ClaimReviewUpdateReport {
  const previous = verifyRevision(before);
  const oldSources = sourceStates(before.episode, previous.captures);
  const current = verifyRevision(after);
  const oldEpisode = previous.result.episode, newEpisode = current.result.episode;
  requireReview(oldEpisode.id === newEpisode.id, "CLAIM_REVIEW_UPDATE_EPISODE_MISMATCH",
    "Compare two revisions of the same Episode ID");

  const newSources = sourceStates(after.episode, current.captures);
  const changedSources: ClaimReviewSourceChange[] = [];
  for (const sourceId of sortedIds([...oldSources.keys(), ...newSources.keys()])) {
    const a = oldSources.get(sourceId), b = newSources.get(sourceId);
    if (a && b && a.metadataHash === b.metadataHash && a.capture?.artifactId === b.capture?.artifactId &&
        a.capture?.byteLength === b.capture?.byteLength && a.capture?.mediaType === b.capture?.mediaType) continue;
    changedSources.push({ sourceId, change: !a ? "added" : !b ? "removed" : "changed",
      ...(a && { before: a }), ...(b && { after: b }) });
  }

  const oldClaims = new Map(previous.result.claims.map(row => [row.claimId, row]));
  const newClaims = new Map(current.result.claims.map(row => [row.claimId, row]));
  const affectedClaims: ClaimReviewImpact[] = [], retainedApprovalIds: string[] = [];
  const affected = { narrationIds: new Set<string>(), shotIds: new Set<string>(), captionIds: new Set<string>() };
  for (const claimId of sortedIds([...oldClaims.keys(), ...newClaims.keys()])) {
    const a = oldClaims.get(claimId), b = newClaims.get(claimId);
    if (a?.review.status === "approved" && b?.review.status === "approved" && a.bindingHash === b.bindingHash &&
        a.review.reviewerId === b.review.reviewerId && a.review.reviewedAt === b.review.reviewedAt &&
        a.review.note === b.review.note) retainedApprovalIds.push(claimId);

    const change = !a ? "added" : !b ? "removed" : a.bindingHash !== b.bindingHash ? "binding-changed" :
      !sameDependents(a.dependents, b.dependents) ? "dependencies-changed" : undefined;
    if (!change) continue;
    affectedClaims.push({ claimId, change, ...(a && { before: claimState(a) }), ...(b && { after: claimState(b) }),
      previousDecisionNoLongerApplies: !!a && a.review.status !== "pending" && (change === "removed" || change === "binding-changed") });
    for (const key of dependencyFields) {
      for (const id of a?.dependents[key] ?? []) affected[key].add(id);
      for (const id of b?.dependents[key] ?? []) affected[key].add(id);
    }
  }

  return { schemaVersion: "1.0.0", episodeId: oldEpisode.id,
    beforeContentHash: oldEpisode.contentHash, afterContentHash: newEpisode.contentHash,
    changedSources, affectedClaims, retainedApprovalIds,
    affectedDependents: { narrationIds: sortedIds(affected.narrationIds), shotIds: sortedIds(affected.shotIds),
      captionIds: sortedIds(affected.captionIds) } };
}
