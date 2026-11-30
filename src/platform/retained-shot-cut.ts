import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ArtifactKind, ArtifactRecord, ArtifactStore } from "../contracts/artifact";
import type { RetainedShotSegment } from "../contracts/retained-shot-segment";
import {
  MULTI_ENGINE_SHOT_CUT_VERSION, type MultiEngineShotCutPlan, type RetainedShotCutReport, type ShotCutEditEntry,
  type ShotCutReplacement,
} from "../contracts/shot-cut";
import type { LocalArtifactLifecycleManager } from "./artifact-lifecycle";
import { parseRetainedShotSegment, type RetainedShotSegmentStore } from "./retained-shot-segment";
import { assembleMultiEngineShotCut, locateMultiEngineShotCutFrame, ShotCutError } from "./shot-cut";

const reportMediaType = "application/json";
const videoMediaType = "video/mp4";
const reportLimit = 512 * 1024;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const idFor = (bytes: Uint8Array) => "sha256:" + sha(bytes);
const isHash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const isId = (v: unknown): v is string => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);
const isInteger = (n: number, min = 1) => Number.isSafeInteger(n) && n >= min;
const nonempty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const owner = (id: string) => ({ ownerType: "shot-cut" as const, ownerId: id });

export class RetainedShotCutError extends Error {
  readonly code: string;
  constructor(code: "MISSING" | "INTEGRITY", message: string) {
    super(message);
    this.name = "RetainedShotCutError";
    this.code = "RETAINED_SHOT_CUT_" + code;
  }
}

function encodeReport(report: RetainedShotCutReport): Uint8Array {
  const canonical = JSON.stringify(report, (_key, data: unknown) =>
    data && typeof data === "object" && !Array.isArray(data)
      ? Object.fromEntries(Object.entries(data).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : data);
  const bytes = new TextEncoder().encode(canonical + "\n");
  if (bytes.byteLength > reportLimit) throw new RetainedShotCutError("INTEGRITY", "The assembled cut report exceeds its byte limit.");
  return bytes;
}

function decodeReport(bytes: Uint8Array): RetainedShotCutReport {
  try {
    const report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as RetainedShotCutReport;
    const { plan, media, verification } = report, { width, height, fps } = plan.profile;
    const { rgbFrameHashes, seams } = verification;
    if (plan.schemaVersion !== MULTI_ENGINE_SHOT_CUT_VERSION || !isInteger(width) || width % 2 ||
        !isInteger(height) || height % 2 || !isInteger(fps) || !isInteger(plan.durationFrames) ||
        !Array.isArray(plan.spans) || plan.spans.length !== 3 ||
        media.mediaType !== videoMediaType || media.codec !== "h264" || media.sampleEntry !== "avc1" ||
        media.pixelFormat !== "yuv420p" || media.silent !== true || !isHash(media.contentHash) || !isInteger(media.sizeBytes) ||
        media.frameCount !== plan.durationFrames || media.durationSeconds !== plan.durationFrames / fps ||
        !isInteger(media.timescale) || media.timescale !== fps * 1000 || !isInteger(plan.durationFrames * 1000) ||
        verification.mode !== "lossless-reencode" || verification.allDecodedFramesMatch !== true ||
        !Array.isArray(rgbFrameHashes) || rgbFrameHashes.length !== plan.durationFrames || !rgbFrameHashes.every(isHash) ||
        !Array.isArray(seams) || seams.length !== 2) throw Error("Invalid cut profile or frame evidence");

    let cursor = 0;
    for (const span of plan.spans) {
      const { source, trim, output, renderer } = span;
      if (!isId(span.segmentId) || !nonempty(span.projectId) || !isId(span.mediaArtifactId) ||
          !nonempty(renderer.id) || !nonempty(renderer.version) || !isId(source.snapshot.artifactId) ||
          !nonempty(source.snapshot.id) || !nonempty(source.snapshot.revisionId) || !isHash(source.snapshot.contentHash) ||
          !["scene", "sequence"].includes(source.scope.kind) || !nonempty(source.scope.id) ||
          !isInteger(source.range.startFrame, 0) || !isInteger(source.range.durationFrames) ||
          !isInteger(source.range.startFrame + source.range.durationFrames) || !isInteger(trim.startFrame, 0) ||
          !isInteger(trim.durationFrames) || trim.durationFrames > source.range.durationFrames - trim.startFrame ||
          output.startFrame !== cursor || output.durationFrames !== trim.durationFrames) throw Error("Invalid source placement");
      cursor += output.durationFrames;
    }
    if (cursor !== plan.durationFrames) throw Error("The placements do not cover the cut");
    if (report.replacement !== undefined) {
      const { baseCutId, spanIndex, originalSegmentId, replacementSegmentId } = report.replacement;
      if (Object.keys(report.replacement).length !== 4 || !isId(baseCutId) || !isInteger(spanIndex, 0) || spanIndex > 2 ||
          !isId(originalSegmentId) || !isId(replacementSegmentId) || originalSegmentId === replacementSegmentId ||
          plan.spans[spanIndex].segmentId !== replacementSegmentId) throw Error("Invalid replacement lineage");
    }
    for (const [i, { before, after }] of seams.entries()) {
      const start = plan.spans[i + 1].output.startFrame;
      for (const [frame, marks] of [[start - 1, before], [start, after]] as const) {
        const expected = locateMultiEngineShotCutFrame(plan, frame);
        if (marks.outputFrame !== expected.outputFrame || marks.segmentId !== expected.segmentId ||
            marks.mediaFrame !== expected.mediaFrame || marks.sourceFrame !== expected.sourceFrame ||
            marks.rgbHash !== rgbFrameHashes[frame]) throw Error("Invalid cut witness");
      }
    }
    if (!Buffer.from(encodeReport(report)).equals(bytes)) throw Error("Noncanonical cut report");
    return report;
  } catch (error) {
    if (error instanceof RetainedShotCutError) throw error;
    throw new RetainedShotCutError("INTEGRITY", "The retained cut report or its frame evidence is invalid.");
  }
}

function verifyRecord(record: ArtifactRecord, id: string, kind: ArtifactKind, mediaType: string, size?: number) {
  if (record.id !== id || record.contentHash !== id.slice(7) || record.kind !== kind || record.mediaType !== mediaType ||
      !isInteger(record.sizeBytes) || (size !== undefined && record.sizeBytes !== size))
    throw new RetainedShotCutError("INTEGRITY", "The retained cut artifact metadata differs from its identity.");
}

function validateChoice(choice: ShotCutReplacement): ShotCutReplacement {
  if (!choice || !isInteger(choice.spanIndex, 0) || choice.spanIndex > 2 || !isId(choice.segmentId))
    throw new ShotCutError("SHOT_CUT_REPLACEMENT_INPUT", "Select one placement and a retained segment ID.");
  return { spanIndex: choice.spanIndex, segmentId: choice.segmentId };
}

/** Only substitute a rendition of the same original source frames at the same native profile. */
export function planShotReplacement(
  base: MultiEngineShotCutPlan, choice: ShotCutReplacement, alternate: { id: string; segment: RetainedShotSegment },
): ShotCutEditEntry[] {
  const { spanIndex, segmentId } = validateChoice(choice);
  const original = base.spans[spanIndex];
  if (!original || alternate.id !== segmentId || original.segmentId === segmentId)
    throw new ShotCutError("SHOT_CUT_REPLACEMENT_INPUT", "Use a different retained segment for the selected placement.");
  const segment = parseRetainedShotSegment(alternate.segment);
  const { width, height, fps } = base.profile;
  if (segment.profile.width !== width || segment.profile.height !== height || segment.profile.fps !== fps)
    throw new ShotCutError("SHOT_CUT_REPLACEMENT_PROFILE", "The replacement must keep the exact native dimensions and frame rate.");
  if (segment.projectId !== original.projectId || !isDeepStrictEqual(segment.source, original.source))
    throw new ShotCutError("SHOT_CUT_REPLACEMENT_SOURCE", "The replacement must bind the same immutable snapshot, scope and full source range.");
  return base.spans.map((span, i) => ({ segmentId: i === spanIndex ? segmentId : span.segmentId, trim: { ...span.trim } }));
}

/** Owns the verified report and final video, independently of the input segments' owners. */
export class RetainedShotCutStore {
  constructor(
    private readonly artifacts: ArtifactStore,
    private readonly lifecycle: LocalArtifactLifecycleManager,
    private readonly segments: Pick<RetainedShotSegmentStore, "read">,
  ) {}

  async retain(edit: readonly ShotCutEditEntry[], signal?: AbortSignal) {
    const { bytes: videoBytes, report } = await assembleMultiEngineShotCut(this.segments, edit, signal);
    return this.publish(videoBytes, report, signal);
  }

  /** Create and verify a distinct retained variant. Its base stays readable by its original ID. */
  async replaceShot(baseCutId: string, choice: ShotCutReplacement, signal?: AbortSignal) {
    const selected = validateChoice(choice), { spanIndex, segmentId } = selected;
    signal?.throwIfAborted();
    const base = (await this.read(baseCutId)).report;
    if (base.plan.spans[spanIndex].segmentId === segmentId)
      throw new ShotCutError("SHOT_CUT_REPLACEMENT_INPUT", "The selected placement already uses this retained segment.");
    signal?.throwIfAborted();
    const alternate = await this.segments.read(segmentId);
    signal?.throwIfAborted();
    const edit = planShotReplacement(base.plan, selected, { id: alternate.record.id, segment: alternate.segment });
    // Assemble exactly the verified choice even if other work is changing retention concurrently.
    const retained = { read: (id: string) => id === segmentId ? Promise.resolve(alternate) : this.segments.read(id) };
    const { bytes, report } = await assembleMultiEngineShotCut(retained, edit, signal);
    const original = base.plan.spans[spanIndex];
    const expectedSpans = base.plan.spans.map((span, i) => i === spanIndex ? {
      ...span, segmentId, renderer: alternate.segment.renderer, mediaArtifactId: alternate.segment.media.artifactId,
    } : span);
    const { startFrame, durationFrames } = original.output;
    if (!isDeepStrictEqual(report.plan, { ...base.plan, spans: expectedSpans }) ||
        report.verification.rgbFrameHashes.some((hash, frame) =>
          (frame < startFrame || frame >= startFrame + durationFrames) && hash !== base.verification.rgbFrameHashes[frame]))
      throw new ShotCutError("SHOT_CUT_REPLACEMENT_FRAMES", "Replacement must keep every other placement and decoded frame unchanged.");
    return this.publish(bytes, {
      ...report, replacement: { baseCutId, spanIndex, originalSegmentId: original.segmentId, replacementSegmentId: segmentId },
    }, signal);
  }

  private async publish(videoBytes: Uint8Array, report: RetainedShotCutReport, signal?: AbortSignal) {
    const reportBytes = encodeReport(report), videoId = idFor(videoBytes), reportId = idFor(reportBytes);
    decodeReport(reportBytes);
    signal?.throwIfAborted();
    const video = await this.artifacts.put({ bytes: videoBytes, kind: "video", mediaType: videoMediaType,
      provenance: { sourceArtifactIds: report.plan.spans.map(span => span.mediaArtifactId) } });
    verifyRecord(video, videoId, "video", videoMediaType, videoBytes.byteLength);
    const record = await this.artifacts.put({ bytes: reportBytes, kind: "data", mediaType: reportMediaType,
      provenance: { sourceArtifactIds: [videoId, ...(report.replacement ? [report.replacement.baseCutId] : []),
        ...report.plan.spans.map(span => span.segmentId)] } });
    verifyRecord(record, reportId, "data", reportMediaType, reportBytes.byteLength);
    signal?.throwIfAborted();
    // The report reference is the publication marker and is attached last under the lifecycle lock.
    await this.lifecycle.attachBatch([
      { ...owner(reportId), artifactId: videoId, role: "video" },
      { ...owner(reportId), artifactId: reportId, role: "report" },
    ]);
    return { record, report, reportBytes, videoBytes };
  }

  private async readArtifact(id: string, kind: ArtifactKind, mediaType: string, size?: number, max?: number) {
    try {
      const record = await this.artifacts.get(id);
      if (!record) throw new RetainedShotCutError("MISSING", "A retained cut artifact is missing.");
      verifyRecord(record, id, kind, mediaType, size);
      if (max !== undefined && record.sizeBytes > max)
        throw new RetainedShotCutError("INTEGRITY", "The retained cut artifact exceeds its byte limit.");
      const bytes = await this.artifacts.read(id);
      if (!bytes) throw new RetainedShotCutError("MISSING", "The retained cut artifact bytes are missing.");
      if (bytes.byteLength !== record.sizeBytes || idFor(bytes) !== id)
        throw new RetainedShotCutError("INTEGRITY", "The retained cut bytes differ from their content hash.");
      return { record, bytes };
    } catch (error) {
      if (error instanceof RetainedShotCutError) throw error;
      throw new RetainedShotCutError("INTEGRITY", "The retained cut artifact could not be verified.");
    }
  }

  async read(id: string) {
    if (!isId(id)) throw new RetainedShotCutError("INTEGRITY", "Use a content-addressed cut ID.");
    const retained = async (artifactId: string, role: string) =>
      (await this.lifecycle.references(artifactId)).some(ref => ref.ownerType === "shot-cut" && ref.ownerId === id && ref.role === role);
    if (!await retained(id, "report")) throw new RetainedShotCutError("MISSING", "No committed cut matches this ID.");
    const { record, bytes: reportBytes } = await this.readArtifact(id, "data", reportMediaType, undefined, reportLimit);
    const report = decodeReport(reportBytes), { contentHash, sizeBytes } = report.media;
    const videoId = "sha256:" + contentHash;
    if (!await retained(videoId, "video")) throw new RetainedShotCutError("MISSING", "The cut no longer retains its video.");
    const { bytes: videoBytes } = await this.readArtifact(videoId, "video", videoMediaType, sizeBytes);
    return { record, report, reportBytes, videoBytes };
  }
}
