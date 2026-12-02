import Ajv from "ajv";
import { createHash } from "node:crypto";
import episodeSchema from "../../schemas/episode.schema.json";
import editorialSchema from "../../schemas/editorial-evidence.schema.json";
import type { EditorialClaimEvidence, EditorialEvidencePackage, EditorialLocator } from "../contracts/editorial-evidence";
import type { EpisodePackage } from "../contracts/episode";

type Diagnostic = "EDITORIAL_EPISODE_INVALID" | "EDITORIAL_SCHEMA_INVALID" | "EDITORIAL_EPISODE_MISMATCH" |
  "EDITORIAL_REFERENCE_INVALID" | "EDITORIAL_SOURCE_MISSING" | "EDITORIAL_SOURCE_MISMATCH" |
  "EDITORIAL_LOCATOR_MISMATCH" | "EDITORIAL_CLAIM_MISMATCH" | "EDITORIAL_REVIEW_INVALID" | "EDITORIAL_REVIEW_STALE";

export class EditorialEvidenceError extends Error {
  constructor(readonly code: Diagnostic, message: string) { super(message); this.name = "EditorialEvidenceError"; }
}
function requireEvidence(condition: unknown, code: Diagnostic, message: string): asserts condition {
  if (!condition) throw new EditorialEvidenceError(code, message);
}

const ajv = new Ajv({ strict: true });
const validateEpisode = ajv.compile<EpisodePackage>(episodeSchema);
const validateEvidence = ajv.compile<EditorialEvidencePackage>(editorialSchema);
const utf8 = new TextDecoder("utf-8", { fatal: true });
const byteHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function hashJson(value: unknown) {
  // Hash JSON values, not input formatting. Preserve array order and use locale-independent key ordering.
  const canonical = JSON.stringify(value, (_key, child: unknown) =>
    child && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.keys(child).sort().map(key => [key, (child as Record<string, unknown>)[key]]))
      : child);
  return createHash("sha256").update(canonical).digest("hex");
}

export function hashEditorialEpisode(episode: EpisodePackage) {
  return hashJson(episode);
}

function index<T>(rows: readonly T[], getId: (row: T) => string, label: string) {
  const indexed = new Map<string, T>();
  for (const row of rows) {
    const id = getId(row);
    requireEvidence(!indexed.has(id), "EDITORIAL_REFERENCE_INVALID", `Duplicate ${label} identity: ${id}`);
    indexed.set(id, row);
  }
  return indexed;
}

function indexes(episode: EpisodePackage, bundle: EditorialEvidencePackage) {
  return {
    claims: index(episode.claims, row => row.id, "Episode claim"),
    sources: index(episode.sources, row => row.id, "Episode source"),
    captures: index(bundle.sources, row => row.sourceId, "source capture"),
    citations: index(bundle.citations, row => row.id, "citation"),
    editorial: index(bundle.claims, row => row.claimId, "claim evidence"),
  };
}

function claimBinding(episodeId: string, rows: ReturnType<typeof indexes>, record: EditorialClaimEvidence) {
  const claim = rows.claims.get(record.claimId);
  requireEvidence(claim, "EDITORIAL_REFERENCE_INVALID", "Unknown claim: " + record.claimId);
  const sources = [...claim.sourceIds].sort().map(id => {
    const source = rows.sources.get(id);
    requireEvidence(source, "EDITORIAL_REFERENCE_INVALID", "Unknown source on claim " + claim.id + ": " + id);
    return { source, capture: rows.captures.get(id) ?? null };
  });
  const citations = [...record.citationIds].sort().map(id => {
    const citation = rows.citations.get(id);
    requireEvidence(citation && claim.sourceIds.includes(citation.sourceId), "EDITORIAL_REFERENCE_INVALID",
      "Unknown or misattributed citation on claim " + claim.id + ": " + id);
    return citation;
  });
  return hashJson({ domain: "sciencemotion/editorial-review/v1", episodeId,
    claim: { ...claim, sourceIds: [...claim.sourceIds].sort() }, kind: record.kind,
    disclosure: record.kind === "illustrative" ? record.disclosure : null, sources, citations });
}

/** A fingerprint of the exact material under review. Does not create or authenticate a decision. */
export function hashEditorialClaimBinding(episode: EpisodePackage, bundle: EditorialEvidencePackage, claimId: string) {
  const rows = indexes(episode, bundle), record = rows.editorial.get(claimId);
  requireEvidence(record, "EDITORIAL_REFERENCE_INVALID", "Unknown claim evidence: " + claimId);
  return claimBinding(episode.episode.id, rows, record);
}

function pointerValue(root: unknown, pointer: string) {
  let value = root;
  for (const escaped of pointer === "" ? [] : pointer.slice(1).split("/")) {
    const key = escaped.replaceAll("~1", "/").replaceAll("~0", "~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key) ||
        (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function hasUniqueJsonKeys(text: string) {
  // JSON.parse has already checked syntax. Scan the original tokens because it silently keeps
  // the last duplicate member, whereas an exact JSON Pointer must not resolve an ambiguous key.
  const containers: (Set<string> | undefined)[] = [];
  let keyToken: string | undefined;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/gs)) {
    if (token.startsWith('"')) { keyToken = token; continue; }
    if (token === "{") containers.push(new Set());
    else if (token === "[") containers.push(undefined);
    else if (token === "}" || token === "]") containers.pop();
    else if (token === ":") {
      const keys = containers.at(-1)!, key = JSON.parse(keyToken!) as string;
      if (keys.has(key)) return false;
      keys.add(key);
    }
    keyToken = undefined;
  }
  return true;
}

type LocatorDocument = { text: string; lines?: string[]; parsed?: { value: unknown } };
function matchesLocator(source: LocatorDocument, mediaType: string, locator: EditorialLocator): boolean {
  if (locator.kind === "utf8-lines") {
    // CRLF and LF both delimit lines. A terminal newline doesn't add an extra source line.
    if (!source.lines) {
      source.lines = source.text.split(/\r?\n/);
      if (source.lines.at(-1) === "") source.lines.pop();
    }
    const { startLine, endLine, quote } = locator;
    return endLine >= startLine && endLine <= source.lines.length && source.lines.slice(startLine - 1, endLine).join("\n") === quote;
  }
  if (mediaType !== "application/json") return false;
  if (!source.parsed) {
    try {
      const value: unknown = JSON.parse(source.text);
      if (!hasUniqueJsonKeys(source.text)) return false;
      source.parsed = { value };
    }
    catch { return false; }
  }
  return pointerValue(source.parsed.value, locator.pointer) === locator.expected;
}

function validReviewTime(text: string) {
  const dt = new Date(text);
  if (!Number.isFinite(dt.getTime())) return false;
  const exact = text.replace(/(?:\.(\d+))?Z$/, (_all, fraction?: string) => "." + (fraction ?? "").padEnd(3, "0") + "Z");
  return dt.toISOString() === exact;
}

/** Verify an opt-in companion against the Episode and bytes supplied by the trusted caller.
 * No source retrieval, prose accuracy judgment, reviewer authentication, or publishing effect. */
export function verifyEditorialEvidence(episode: EpisodePackage, value: unknown, sourceBytes: ReadonlyMap<string, Uint8Array>) {
  requireEvidence(validateEpisode(episode), "EDITORIAL_EPISODE_INVALID", "Expected the existing Episode 1.0 structure");
  requireEvidence(validateEvidence(value), "EDITORIAL_SCHEMA_INVALID", "Invalid editorial evidence companion");
  const bundle = value;
  requireEvidence(bundle.episode.id === episode.episode.id && bundle.episode.contentHash === hashEditorialEpisode(episode),
    "EDITORIAL_EPISODE_MISMATCH", "Editorial evidence belongs to another Episode revision");
  const rows = indexes(episode, bundle);
  requireEvidence(rows.claims.size === rows.editorial.size, "EDITORIAL_REFERENCE_INVALID", "Expected exactly one record for each Episode claim");

  const documents = new Map<string, LocatorDocument>();
  for (const capture of bundle.sources) {
    requireEvidence(rows.sources.has(capture.sourceId), "EDITORIAL_REFERENCE_INVALID", "Capture refers to an unknown Episode source: " + capture.sourceId);
    const bytes = sourceBytes.get(capture.artifactId);
    requireEvidence(bytes instanceof Uint8Array, "EDITORIAL_SOURCE_MISSING", "Captured source bytes were not supplied: " + capture.sourceId);
    requireEvidence(bytes.length === capture.byteLength && "sha256:" + byteHash(bytes) === capture.artifactId,
      "EDITORIAL_SOURCE_MISMATCH", "Captured source sizes or hashes differ: " + capture.sourceId);
    try { documents.set(capture.sourceId, { text: utf8.decode(bytes) }); }
    catch { throw new EditorialEvidenceError("EDITORIAL_SOURCE_MISMATCH", "Captured source is not valid UTF-8: " + capture.sourceId); }
  }

  for (const citation of bundle.citations) {
    const capture = rows.captures.get(citation.sourceId);
    requireEvidence(capture, "EDITORIAL_REFERENCE_INVALID", "Citation has no captured source: " + citation.id);
    requireEvidence(matchesLocator(documents.get(citation.sourceId)!, capture.mediaType, citation.locator),
      "EDITORIAL_LOCATOR_MISMATCH", "Locator does not match captured source: " + citation.id);
  }

  const referenced = new Set<string>();
  const summary = { factual: 0, illustrative: 0, pending: 0, approved: 0, rejected: 0 };
  const claims = bundle.claims.map(record => {
    const claim = rows.claims.get(record.claimId);
    requireEvidence(claim, "EDITORIAL_REFERENCE_INVALID", "Unknown Episode claim: " + record.claimId);
    const illustrated = claim.confidence === "illustrative";
    requireEvidence((record.kind === "illustrative") === illustrated && (!illustrated || claim.sourceIds.length === 0),
      "EDITORIAL_CLAIM_MISMATCH", "Illustration must not be represented as a sourced factual claim: " + claim.id);
    const bindingHash = claimBinding(episode.episode.id, rows, record);
    const citedSources = new Set(record.citationIds.map(id => {
      referenced.add(id);
      return rows.citations.get(id)!.sourceId;
    }));
    const { review } = record;
    if (review.status === "approved" && record.kind === "factual") {
      requireEvidence(citedSources.size > 0 && claim.sourceIds.every(id => citedSources.has(id)),
        "EDITORIAL_REVIEW_INVALID", "Approved factual claim requires citations for each declared source: " + claim.id);
    }
    if (review.status !== "pending") {
      requireEvidence(validReviewTime(review.reviewedAt), "EDITORIAL_REVIEW_INVALID", "Invalid UTC review time: " + claim.id);
      requireEvidence(review.bindingHash === bindingHash, "EDITORIAL_REVIEW_STALE", "Review is not bound to the current claim and source evidence: " + claim.id);
    }
    summary[record.kind]++;
    summary[review.status]++;
    return { claimId: claim.id, kind: record.kind, citationIds: [...record.citationIds], status: review.status, bindingHash };
  });
  requireEvidence(referenced.size === rows.citations.size, "EDITORIAL_REFERENCE_INVALID", "Editorial companion contains unlinked citations");
  return { episode: { ...bundle.episode }, sources: structuredClone(bundle.sources), citations: structuredClone(bundle.citations), claims, summary };
}
