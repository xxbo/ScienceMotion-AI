import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Ajv from "ajv";
import schema from "../../schemas/retained-shot-segment.schema.json";
import standaloneSchema from "../../schemas/standalone-shot-segment.schema.json";
import type { ArtifactRecord, ArtifactStore } from "../contracts/artifact";
import type { RenderJobReceipt, RenderJobRecord } from "../contracts/render-job";
import {
  RETAINED_SHOT_SEGMENT_VERSION, STANDALONE_SHOT_SEGMENT_VERSION, type RenderJobRetainedShotSegment,
  type RetainedShotSegment, type StandaloneRetainedShotSegment, type StandaloneShotSegmentReceipt,
} from "../contracts/retained-shot-segment";
import type { LocalArtifactLifecycleManager } from "./artifact-lifecycle";
import { verifyDeliveryVideo } from "./creative-delivery-media";
import { assertFiniteJson } from "./project-creative-edits";
import { hashProject, type ProjectSnapshot } from "./project-snapshots";
import { validateJobRecord } from "./render-job-validation";

const schemas = new Ajv({ ownProperties: true, schemas: [schema] });
const validateJobSegment = schemas.compile<RenderJobRetainedShotSegment>(schema);
const validateStandaloneSegment = schemas.compile<StandaloneRetainedShotSegment>(standaloneSchema);
const hashPattern = /^[a-f0-9]{64}$/;
const videoByteLimit = 64 * 1024 * 1024;
const manifestLimit = 16 * 1024, snapshotLimit = 8 * 1024 * 1024 + manifestLimit;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const artifactId = (bytes: Uint8Array) => "sha256:" + sha256(bytes);
const dataMediaType = "application/json";
const run = promisify(execFile);

export class RetainedShotSegmentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RetainedShotSegmentError";
  }
}
function fail(code: string, message: string): never {
  throw new RetainedShotSegmentError("SHOT_SEGMENT_" + code, message);
}

export function parseRetainedShotSegment(value: RenderJobRetainedShotSegment): RenderJobRetainedShotSegment;
export function parseRetainedShotSegment(value: StandaloneRetainedShotSegment): StandaloneRetainedShotSegment;
export function parseRetainedShotSegment(value: unknown): RetainedShotSegment;
export function parseRetainedShotSegment(value: unknown): RetainedShotSegment {
  try { assertFiniteJson(value); }
  catch { fail("SCHEMA", "Segment descriptors must be finite JSON."); }
  const edition = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
  const validate = edition === STANDALONE_SHOT_SEGMENT_VERSION ? validateStandaloneSegment : validateJobSegment;
  if (!validate(value)) {
    const e = validate.errors![0];
    fail("SCHEMA", (e.instancePath || "/") + " " + e.message);
  }
  const segment = value as RetainedShotSegment, { range } = segment.source;
  if (!Number.isSafeInteger(range.startFrame + range.durationFrames) || segment.media.frameCount !== range.durationFrames)
    fail("RANGE", "The half-open source range must match the full decoded frame count.");
  if (segment.media.artifactId !== "sha256:" + segment.media.contentHash)
    fail("INTEGRITY", "The media ID must equal its content hash.");
  return structuredClone(segment);
}

function encodeJson(value: unknown, limit: number) {
  const text = JSON.stringify(value, (_key, data: unknown) =>
    data && typeof data === "object" && !Array.isArray(data)
      ? Object.fromEntries(Object.entries(data).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : data) + "\n";
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > limit) fail("SCHEMA", "The retained JSON exceeds its byte limit.");
  return bytes;
}
function decodeJson(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return fail("SCHEMA", "Retained JSON is unreadable."); }
}

type Source = RetainedShotSegment["source"];
type Profile = RetainedShotSegment["profile"];
type VideoIdentity = Pick<RenderJobReceipt, "artifactId" | "contentHash" | "sizeBytes" | "mediaType">;
function verifySource(snapshot: ProjectSnapshot, projectId: string, source: Source, profile: Profile) {
  const document = snapshot?.document, declared = source.snapshot;
  if (!document || !Array.isArray(document.sequences) || !Array.isArray(document.scenes) || !Array.isArray(document.revisions) ||
      document.schemaVersion !== "1.1.0" || snapshot.schemaVersion !== document.schemaVersion || !Number.isFinite(Date.parse(snapshot.createdAt)) ||
      snapshot.projectId !== projectId || document.project?.id !== projectId || declared.id !== snapshot.id ||
      declared.revisionId !== document.revisions.at(-1)?.id || snapshot.contentHash !== declared.contentHash ||
      hashProject(document) !== declared.contentHash)
    fail("SOURCE", "Use the exact project, immutable snapshot, revision and content hash from the producer.");
  const sequence = document.sequences[0], { scope, range } = source;
  if (!sequence || profile.width !== sequence.width || profile.height !== sequence.height || profile.fps !== sequence.fps)
    fail("PROFILE", "The segment profile must be the snapshot's native profile.");
  const selection = scope.kind === "sequence" ? sequence : document.scenes.find(scene => scene.id === scope.id);
  if (!selection || selection.id !== scope.id || !Number.isSafeInteger(selection.durationFrames) ||
      !Number.isSafeInteger(sequence.durationFrames) || range.startFrame + range.durationFrames > Math.min(selection.durationFrames, sequence.durationFrames))
    fail("RANGE", "The segment range is outside the admitted source selection.");
}

async function verifyMp4(bytes: Uint8Array, profile: Profile, range: Source["range"], signal: AbortSignal) {
  const work = await mkdtemp(join(tmpdir(), "sciencemotion-shot-segment-"));
  try {
    const path = join(work, "segment.mp4");
    await writeFile(path, bytes, { signal });
    const decoded = await verifyDeliveryVideo(path, profile, range, false, signal);
    if (decoded.codec !== "h264" || decoded.audio) fail("MEDIA", "A retained segment requires a silent H.264 MP4.");
    const { stdout } = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0",
      "-show_frames", "-show_entries", "stream=pix_fmt,time_base:frame=best_effort_timestamp", "-of", "json", path],
    { signal, maxBuffer: 512 * 1024 });
    const probe = JSON.parse(stdout) as { streams: { pix_fmt: string; time_base: string }[]; frames: { best_effort_timestamp: number }[] };
    const [video] = probe.streams, base = /^([1-9]\d*)\/([1-9]\d*)$/.exec(video?.time_base ?? "");
    if (video?.pix_fmt !== "yuv420p" || !base || probe.frames.length !== range.durationFrames)
      fail("MEDIA", "Use a yuv420p MP4 with one timestamp per decoded frame.");
    const numerator = BigInt(base[1]), denominator = BigInt(base[2]), fps = BigInt(profile.fps);
    if (probe.frames.some(({ best_effort_timestamp: pts }, i) =>
      !Number.isSafeInteger(pts) || BigInt(pts) * numerator * fps !== BigInt(i) * denominator))
      fail("MEDIA", "Video frame timestamps must start at zero and follow the admitted constant frame rate.");
    return { frameCount: decoded.frames, rgbHash: decoded.rgbHash };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RetainedShotSegmentError) throw error;
    fail("MEDIA", error instanceof Error ? error.message : "The video could not be verified.");
  } finally { await rm(work, { recursive: true, force: true }); }
}

const owner = (id: string) => ({ ownerType: "shot-segment" as const, ownerId: id });
function verifyDataRecord(record: ArtifactRecord, id: string, expectedSize?: number) {
  if (record.id !== id || record.contentHash !== id.slice(7) || record.uri !== "artifact://sha256/" + id.slice(7) ||
      record.kind !== "data" || record.mediaType !== dataMediaType || (expectedSize !== undefined && record.sizeBytes !== expectedSize))
    fail("INTEGRITY", "Retained JSON metadata differs from the expected artifact.");
}

function verifyVideoRecord(record: ArtifactRecord, video: VideoIdentity) {
  if (record.id !== video.artifactId || record.contentHash !== video.contentHash ||
      record.uri !== "artifact://sha256/" + video.contentHash || record.kind !== "video" ||
      record.mediaType !== video.mediaType || record.sizeBytes !== video.sizeBytes)
    fail("INTEGRITY", "Retained video metadata differs from the expected artifact.");
}

/** Trusted local handoff, independent of producer/workspace ownership after a successful retain. */
export class RetainedShotSegmentStore {
  constructor(private readonly artifacts: ArtifactStore, private readonly lifecycle: LocalArtifactLifecycleManager) {}

  private async readData(id: string, limit: number) {
    try {
      const record = await this.artifacts.get(id);
      if (!record) fail("MISSING", "A retained segment artifact is missing.");
      verifyDataRecord(record, id);
      if (!Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 1 || record.sizeBytes > limit)
        fail("INTEGRITY", "Retained JSON has an invalid size.");
      const bytes = await this.artifacts.read(id);
      if (!bytes) fail("MISSING", "Retained JSON bytes are missing.");
      if (bytes.byteLength !== record.sizeBytes || artifactId(bytes) !== id) fail("INTEGRITY", "Retained JSON bytes differ from their hash.");
      return { record, bytes };
    } catch (error) {
      if (error instanceof RetainedShotSegmentError) throw error;
      fail("INTEGRITY", "The retained JSON could not be verified.");
    }
  }

  private async readVideo(video: VideoIdentity) {
    try {
      const record = await this.artifacts.get(video.artifactId);
      if (!record) fail("MISSING", "The retained segment's video is missing.");
      verifyVideoRecord(record, video);
      const bytes = await this.artifacts.read(video.artifactId);
      if (!bytes) fail("MISSING", "The retained segment's video bytes are missing.");
      if (bytes.byteLength !== video.sizeBytes || sha256(bytes) !== video.contentHash)
        fail("INTEGRITY", "The stored video differs from the retained hash.");
      return bytes;
    } catch (error) {
      if (error instanceof RetainedShotSegmentError) throw error;
      fail("INTEGRITY", "The stored video could not be verified.");
    }
  }

  private async publish<Segment extends RetainedShotSegment>(
    segment: Segment, snapshotBytes: Uint8Array, decodedRgbHash: string, signal?: AbortSignal,
  ) {
    const manifest = encodeJson(segment, manifestLimit), { source, media } = segment;
    signal?.throwIfAborted();
    const provenance = { projectId: segment.projectId };
    const storedSnapshot = await this.artifacts.put({ bytes: snapshotBytes, kind: "data", mediaType: dataMediaType, provenance });
    verifyDataRecord(storedSnapshot, source.snapshot.artifactId, snapshotBytes.byteLength);
    const record = await this.artifacts.put({ bytes: manifest, kind: "data", mediaType: dataMediaType,
      provenance: { ...provenance, sourceArtifactIds: [storedSnapshot.id, media.artifactId] } });
    verifyDataRecord(record, artifactId(manifest), manifest.byteLength);
    signal?.throwIfAborted();
    const retention = owner(record.id);
    await this.lifecycle.attachBatch([
      { ...retention, artifactId: storedSnapshot.id, role: "source-snapshot" },
      { ...retention, artifactId: media.artifactId, role: "video" },
      { ...retention, artifactId: record.id, role: "descriptor" },
    ]);
    // The decoder's transient RGB conversion does not participate in the segment identity.
    return { record, segment, decodedRgbHash };
  }

  async retain(snapshotInput: ProjectSnapshot, jobInput: RenderJobRecord, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const snapshot = structuredClone(snapshotInput), job = structuredClone(jobInput);
    try { validateJobRecord(job); }
    catch { fail("JOB", "The supplied render record is not valid."); }
    const { input, result } = job, { profile, render } = input;
    if (job.state !== "succeeded" || !result || render.operation !== "video" || result.mediaType !== "video/mp4")
      fail("JOB", "A completed video render receipt is required.");
    if (!Number.isSafeInteger(profile.fps) || profile.width % 2 || profile.height % 2)
      fail("PROFILE", "V1 segments use integer FPS and even native dimensions.");
    const snapshotBytes = encodeJson(snapshot, snapshotLimit);
    const source: Source = { snapshot: { ...input.snapshot, artifactId: artifactId(snapshotBytes) },
      scope: render.sceneId === undefined ? { kind: "sequence", id: snapshot?.document?.sequences?.[0]?.id ?? "" } :
        { kind: "scene", id: render.sceneId },
      range: { startFrame: render.startFrame, durationFrames: render.durationFrames } };
    verifySource(snapshot, input.projectId, source, profile);
    const bytes = await this.readVideo(result);
    const verificationSignal = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    const observed = await verifyMp4(bytes, profile, source.range, verificationSignal);
    const segment = parseRetainedShotSegment({ schemaVersion: RETAINED_SHOT_SEGMENT_VERSION, projectId: input.projectId, source,
      origin: { kind: "render-job", jobId: job.id, inputHash: job.inputHash }, renderer: input.renderer, profile,
      media: { artifactId: result.artifactId, contentHash: result.contentHash, sizeBytes: result.sizeBytes, mediaType: result.mediaType,
        codec: "h264", pixelFormat: "yuv420p", silent: true, frameCount: observed.frameCount } });
    return this.publish(segment, snapshotBytes, observed.rgbHash, signal);
  }

  /** Admit already-rendered bytes and producer evidence without creating or looking up a Host job. */
  async retainStandalone(
    snapshotInput: ProjectSnapshot, receiptInput: StandaloneShotSegmentReceipt, videoInput: Uint8Array, signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const receipt = structuredClone(receiptInput), snapshot = structuredClone(snapshotInput);
    if (receipt?.schemaVersion !== "1.0.0" || receipt.status !== "passed" || !receipt.snapshot || !receipt.scope ||
        !receipt.range || !receipt.renderer || !receipt.profile || typeof receipt.media?.rgbHash !== "string" ||
        !hashPattern.test(receipt.media.rgbHash))
      fail("RECEIPT", "Use a passing, source-bound standalone verifier receipt.");
    const { profile, range, projectId } = receipt;
    if (!Number.isSafeInteger(profile.fps) || profile.fps < 1 || profile.fps > 120 ||
        ![profile.width, profile.height].every(value => Number.isSafeInteger(value) && value >= 2 && value <= 7680 && value % 2 === 0))
      fail("PROFILE", "Use integer FPS and even native dimensions.");
    if (!(videoInput instanceof Uint8Array) || videoInput.byteLength < 8 || videoInput.byteLength > videoByteLimit)
      fail("MEDIA", "The standalone MP4 is outside the admitted byte bounds.");
    const snapshotBytes = encodeJson(snapshot, snapshotLimit);
    const source: Source = { snapshot: { ...receipt.snapshot, artifactId: artifactId(snapshotBytes) },
      scope: receipt.scope, range };
    const segment = parseRetainedShotSegment({ schemaVersion: STANDALONE_SHOT_SEGMENT_VERSION, projectId, source,
      origin: { kind: "standalone", inputHash: receipt.inputHash, evidenceHash: receipt.evidenceHash },
      renderer: receipt.renderer, profile, media: { artifactId: "sha256:" + receipt.media.contentHash,
        contentHash: receipt.media.contentHash, sizeBytes: receipt.media.sizeBytes, mediaType: "video/mp4",
        codec: "h264", pixelFormat: "yuv420p", silent: true, frameCount: range.durationFrames } });
    verifySource(snapshot, projectId, source, profile);
    const bytes = new Uint8Array(videoInput);
    if (bytes.byteLength !== segment.media.sizeBytes || sha256(bytes) !== segment.media.contentHash)
      fail("INTEGRITY", "Standalone video bytes differ from the producer receipt.");
    const verificationSignal = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    const observed = await verifyMp4(bytes, profile, range, verificationSignal);
    if (observed.rgbHash !== receipt.media.rgbHash)
      fail("INTEGRITY", "Decoded standalone video differs from the producer evidence.");
    signal?.throwIfAborted();
    const stored = await this.artifacts.put({ bytes, kind: "video", mediaType: segment.media.mediaType,
      provenance: { projectId, parametersHash: receipt.inputHash } });
    verifyVideoRecord(stored, segment.media);
    return this.publish(segment, snapshotBytes, observed.rgbHash, signal);
  }

  async read(id: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) fail("INTEGRITY", "Use a content-addressed segment ID.");
    const retained = async (artifactId: string, role: string) =>
      (await this.lifecycle.references(artifactId)).some(r => r.ownerType === "shot-segment" && r.ownerId === id && r.role === role);
    if (!await retained(id, "descriptor")) fail("MISSING", "No committed segment matches this ID.");
    const { record, bytes: descriptorBytes } = await this.readData(id, manifestLimit);
    const segment = parseRetainedShotSegment(decodeJson(descriptorBytes));
    const { source, media } = segment;
    if (!await retained(source.snapshot.artifactId, "source-snapshot") || !await retained(media.artifactId, "video"))
      fail("MISSING", "The segment no longer retains both dependencies.");
    const { bytes: sourceBytes } = await this.readData(source.snapshot.artifactId, snapshotLimit);
    const snapshot = decodeJson(sourceBytes) as ProjectSnapshot;
    verifySource(snapshot, segment.projectId, source, segment.profile);
    const videoBytes = await this.readVideo(media);
    return { record, segment, descriptorBytes, snapshot, sourceBytes, videoBytes };
  }
}
