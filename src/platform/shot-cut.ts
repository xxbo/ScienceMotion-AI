import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RetainedShotSegment } from "../contracts/retained-shot-segment";
import {
  MULTI_ENGINE_SHOT_CUT_VERSION, SHOT_CUT_EDIT_VERSION, SHOT_CUT_VERSION, type MultiEngineShotCutPlan,
  type MultiEngineShotCutReport, type ShotCutEditEntry, type ShotCutEditPlan, type ShotCutEditReport,
  type ShotCutEditSpan, type ShotCutFrame, type ShotCutPlan, type ShotCutReport, type ShotCutSpan,
} from "../contracts/shot-cut";
import { parseRetainedShotSegment, type RetainedShotSegmentStore } from "./retained-shot-segment";

const run = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const idPattern = /^sha256:[a-f0-9]{64}$/;
const ticksPerFrame = 1000;
const ffmpegBase = ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe"];

export class ShotCutError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ShotCutError";
  }
}
function fail(code: string, message: string): never {
  throw new ShotCutError("SHOT_CUT_" + code, message);
}

export function planShotCut(sources: readonly { id: string; segment: RetainedShotSegment }[]): ShotCutPlan {
  if (sources.length !== 2 || sources.some(source => !idPattern.test(source.id)))
    fail("INPUT", "Provide two ordered retained segment IDs.");
  // No dependency on engine, snapshot or scope identity. The native clock and geometry must agree.
  const [first, second] = sources.map(source => parseRetainedShotSegment(source.segment));
  const profile = first.profile;
  if (profile.width !== second.profile.width || profile.height !== second.profile.height || profile.fps !== second.profile.fps)
    fail("PROFILE", "A stream-copy cut needs the same native width, height and frame rate.");
  const span = (index: number, segment: RetainedShotSegment, startFrame: number): ShotCutSpan => ({
    segmentId: sources[index].id, projectId: segment.projectId, source: segment.source, renderer: segment.renderer,
    mediaArtifactId: segment.media.artifactId, output: { startFrame, durationFrames: segment.media.frameCount },
  });
  return { schemaVersion: SHOT_CUT_VERSION, profile, durationFrames: first.media.frameCount + second.media.frameCount,
    spans: [span(0, first, 0), span(1, second, first.media.frameCount)] };
}

type ShotCutLayout<S extends ShotCutSpan = ShotCutSpan> = Pick<ShotCutPlan, "durationFrames"> & { spans: readonly S[] };

function spanAt<S extends ShotCutSpan>(plan: ShotCutLayout<S>, outputFrame: number): S {
  if (!Number.isSafeInteger(outputFrame) || outputFrame < 0 || outputFrame >= plan.durationFrames)
    fail("RANGE", "The frame is outside the cut.");
  const current = plan.spans.find(({ output }) => outputFrame >= output.startFrame && outputFrame < output.startFrame + output.durationFrames);
  if (!current) fail("RANGE", "The frame has no retained source.");
  return current;
}

function mapFrame(span: ShotCutSpan, outputFrame: number, trimStart = 0): ShotCutFrame {
  const mediaFrame = outputFrame - span.output.startFrame + trimStart;
  return { outputFrame, segmentId: span.segmentId, mediaFrame, sourceFrame: span.source.range.startFrame + mediaFrame };
}
export function locateShotCutFrame(plan: ShotCutLayout, outputFrame: number): ShotCutFrame {
  return mapFrame(spanAt(plan, outputFrame), outputFrame);
}

/** An ordinal comparison, not a set or a sample-based similarity check. */
export function assertShotCutFrames(
  plan: ShotCutLayout, expected: readonly (readonly string[])[], actual: readonly string[],
): void {
  if (expected.length !== plan.spans.length || expected.some((part, i) => part.length !== plan.spans[i].output.durationFrames) ||
      actual.length !== plan.durationFrames)
    fail("FRAMES", "Decoded frame counts do not match the cut or its retained segments.");
  for (const [i, { output }] of plan.spans.entries()) {
    for (let j = 0; j < output.durationFrames; j++) {
      const frame = output.startFrame + j;
      if (actual[frame] !== expected[i][j])
        fail("FRAMES", "Decoded output frame " + frame + " differs from retained segment " + (i + 1) + " frame " + j + ".");
    }
  }
}

const childOptions = (signal: AbortSignal) => ({ signal, maxBuffer: 512 * 1024, killSignal: "SIGKILL" as const });

async function frameHashes(path: string, plan: Pick<ShotCutPlan, "profile">, signal: AbortSignal) {
  const { stdout } = await run("ffmpeg", [...ffmpegBase, "-threads", "1", "-i", path, "-map", "0:v:0",
    "-fps_mode", "passthrough", "-threads", "1", "-c:v", "rawvideo", "-pix_fmt", "rgb24",
    "-f", "framehash", "-hash", "sha256", "pipe:1"], childOptions(signal));
  return stdout.trim().split("\n").filter(line => line.trim() && !line.startsWith("#")).map(line => {
    const [stream, , , , frameBytes, hash, ...extra] = line.split(",").map(s => s.trim());
    if (stream !== "0" || Number(frameBytes) !== plan.profile.width * plan.profile.height * 3 ||
        !/^[a-f0-9]{64}$/.test(hash ?? "") || extra.length)
      fail("FRAMES", "Unexpected decoded frame evidence.");
    return hash;
  });
}

type Probe = {
  streams: {
    codec_type: string; codec_name: string; codec_tag_string: string; pix_fmt: string; width: number; height: number;
    avg_frame_rate: string; time_base: string; start_pts: number; duration_ts: number; nb_frames: string;
  }[];
  frames: { best_effort_timestamp: number }[];
};

async function verifyCutClock(
  path: string, plan: Pick<ShotCutPlan, "profile" | "durationFrames">, timescale: number, signal: AbortSignal,
  sampleEntry: "avc3" | "avc1" = "avc3",
): Promise<void> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_frames", "-show_entries",
    "stream=codec_type,codec_name,codec_tag_string,pix_fmt,width,height,avg_frame_rate,time_base,start_pts,duration_ts,nb_frames:frame=best_effort_timestamp",
    "-of", "json", path], childOptions(signal));
  const { streams, frames } = JSON.parse(stdout) as Probe;
  const [video] = streams, { width, height, fps } = plan.profile, count = plan.durationFrames;
  if (streams.length !== 1 || video.codec_type !== "video" || video.codec_name !== "h264" || video.codec_tag_string !== sampleEntry ||
      video.pix_fmt !== "yuv420p" || video.width !== width || video.height !== height || video.avg_frame_rate !== fps + "/1" ||
      video.time_base !== "1/" + timescale || video.start_pts !== 0 || video.duration_ts !== count * ticksPerFrame ||
      Number(video.nb_frames) !== count || frames.length !== count || frames.some((row, i) => row.best_effort_timestamp !== i * ticksPerFrame))
    fail("CLOCK", "The cut must be one silent H.264 track with its exact zero-based native presentation clock.");
}

async function readCutSources(
  store: Pick<RetainedShotSegmentStore, "read">, ids: readonly string[], deadline: AbortSignal,
) {
  deadline.throwIfAborted();
  const entries = [];
  for (const id of ids) {
    const entry = await store.read(id);
    deadline.throwIfAborted();
    if (entry.record.id !== id || "sha256:" + sha(entry.descriptorBytes) !== id ||
        entry.segment.media.sizeBytes !== entry.videoBytes.byteLength || sha(entry.videoBytes) !== entry.segment.media.contentHash)
      fail("SOURCE", "Retained bytes do not match the requested segment.");
    entries.push({ ...entry, id });
  }
  return entries;
}

/** Join whole, verified A segments without re-encoding. Return bytes only after full decode and timing verification. */
export async function assembleShotCut(
  store: Pick<RetainedShotSegmentStore, "read">, segmentIds: readonly string[], signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; report: ShotCutReport }> {
  const ids = [...segmentIds];
  if (ids.length !== 2 || ids.some(id => !idPattern.test(id))) fail("INPUT", "Provide two ordered retained segment IDs.");
  const deadline = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
  const entries = await readCutSources(store, ids, deadline);
  const plan = planShotCut(entries), timescale = plan.profile.fps * ticksPerFrame;
  const work = await mkdtemp(join(tmpdir(), "sciencemotion-shot-cut-"));
  try {
    const expected = [], ffconcat = ["ffconcat version 1.0"];
    for (const [i, entry] of entries.entries()) {
      const input = join(work, "original-" + i + ".mp4"), name = "span-" + i + ".mp4";
      await writeFile(input, entry.videoBytes, { signal: deadline });
      expected.push(await frameHashes(input, plan, deadline));
      // Different engines can emit different MP4 track time bases for the same native FPS.
      await run("ffmpeg", [...ffmpegBase, "-i", input, "-map", "0:v:0", "-c:v", "copy", "-map_metadata", "-1",
        "-video_track_timescale", String(timescale), join(work, name)], childOptions(deadline));
      ffconcat.push("file " + name, "duration " + (plan.spans[i].output.durationFrames / plan.profile.fps).toFixed(9));
    }
    const order = join(work, "cut.ffconcat"), output = join(work, "cut.mp4");
    await writeFile(order, ffconcat.join("\n") + "\n", { signal: deadline });
    // Concat's MP4-to-Annex-B conversion carries each clip's H.264 parameter sets in-band.
    await run("ffmpeg", [...ffmpegBase, "-f", "concat", "-safe", "1", "-auto_convert", "1", "-i", order,
      "-map", "0:v:0", "-c:v", "copy", "-tag:v", "avc3", "-map_metadata", "-1", "-movflags", "+faststart",
      "-video_track_timescale", String(timescale), "-movie_timescale", String(timescale), output], childOptions(deadline));
    await verifyCutClock(output, plan, timescale, deadline);
    const actual = await frameHashes(output, plan, deadline);
    assertShotCutFrames(plan, expected, actual);
    const bytes = await readFile(output, { signal: deadline });
    const nextFrame = plan.spans[1].output.startFrame;
    const witness = (frame: number) => ({ ...locateShotCutFrame(plan, frame), rgbHash: actual[frame] });
    return { bytes, report: { plan,
      media: { mediaType: "video/mp4", codec: "h264", sampleEntry: "avc3", pixelFormat: "yuv420p", silent: true,
        contentHash: sha(bytes), sizeBytes: bytes.length, frameCount: actual.length,
        durationSeconds: plan.durationFrames / plan.profile.fps, timescale },
      verification: { mode: "stream-copy", allDecodedFramesMatch: true, rgbFrameHashes: actual,
        seam: { before: witness(nextFrame - 1), after: witness(nextFrame) } },
    } };
  } catch (error) {
    deadline.throwIfAborted();
    if (error instanceof ShotCutError) throw error;
    fail("MEDIA", error instanceof Error ? error.message : "Unable to assemble verified retained videos.");
  } finally { await rm(work, { recursive: true, force: true }); }
}

function copyEditEntries(edit: readonly ShotCutEditEntry[], count: 2 | 3): ShotCutEditEntry[] {
  if (!Array.isArray(edit) || edit.length !== count)
    fail("INPUT", "Provide exactly " + count + " ordered edit entries.");
  return Array.from(edit, entry => {
    if (!entry || typeof entry.segmentId !== "string" || !idPattern.test(entry.segmentId))
      fail("INPUT", "Each edit entry needs a retained segment ID.");
    const startFrame = entry.trim?.startFrame, durationFrames = entry.trim?.durationFrames;
    if (typeof startFrame !== "number" || !Number.isSafeInteger(startFrame) || startFrame < 0 ||
        typeof durationFrames !== "number" || !Number.isSafeInteger(durationFrames) || durationFrames <= 0)
      fail("TRIM", "A trim needs a nonnegative media start frame and a positive frame count.");
    return { segmentId: entry.segmentId, trim: { startFrame, durationFrames } };
  });
}

type CutSource = { id: string; segment: RetainedShotSegment };
type PlacedCut = ShotCutLayout<ShotCutEditSpan> & Pick<ShotCutPlan, "profile">;

function planPlacements(sources: readonly CutSource[], entries: readonly ShotCutEditEntry[]) {
  const segments = entries.map(({ segmentId }) => {
    const source = sources.find(candidate => candidate.id === segmentId);
    if (!source) fail("SOURCE", "An edit refers to a segment that was not retained.");
    return parseRetainedShotSegment(source.segment);
  });
  const profile = segments[0].profile;
  let durationFrames = 0;
  const spans = segments.map((segment, i): ShotCutEditSpan => {
    if (segment.profile.width !== profile.width || segment.profile.height !== profile.height || segment.profile.fps !== profile.fps)
      fail("PROFILE", "An edit needs the same native width, height and frame rate for every segment.");
    const { trim, segmentId } = entries[i];
    if (trim.durationFrames > segment.media.frameCount - trim.startFrame)
      fail("TRIM", "The trim extends outside its retained media.");
    const output = { startFrame: durationFrames, durationFrames: trim.durationFrames };
    durationFrames += trim.durationFrames;
    if (!Number.isSafeInteger(durationFrames)) fail("TRIM", "The edit frame count exceeds the supported integer range.");
    return { segmentId, projectId: segment.projectId, source: segment.source, renderer: segment.renderer,
      mediaArtifactId: segment.media.artifactId, trim, output };
  });
  return { profile, durationFrames, spans };
}

export function planShotCutEdit(sources: readonly CutSource[], edit: readonly ShotCutEditEntry[]): ShotCutEditPlan {
  const { spans, ...layout } = planPlacements(sources, copyEditEntries(edit, 2));
  return { schemaVersion: SHOT_CUT_EDIT_VERSION, ...layout, spans: [spans[0], spans[1]] };
}

export function planMultiEngineShotCut(sources: readonly CutSource[], edit: readonly ShotCutEditEntry[]): MultiEngineShotCutPlan {
  const { spans, ...layout } = planPlacements(sources, copyEditEntries(edit, 3));
  return { schemaVersion: MULTI_ENGINE_SHOT_CUT_VERSION, ...layout, spans: [spans[0], spans[1], spans[2]] };
}

function locatePlacedFrame(plan: PlacedCut, outputFrame: number) {
  const span = spanAt(plan, outputFrame);
  return mapFrame(span, outputFrame, span.trim.startFrame);
}
export function locateShotCutEditFrame(plan: ShotCutEditPlan, outputFrame: number): ShotCutFrame {
  return locatePlacedFrame(plan, outputFrame);
}
export function locateMultiEngineShotCutFrame(plan: MultiEngineShotCutPlan, outputFrame: number): ShotCutFrame {
  return locatePlacedFrame(plan, outputFrame);
}

async function encodeVerifiedEdit(
  entries: Awaited<ReturnType<typeof readCutSources>>, plan: PlacedCut, deadline: AbortSignal,
) {
  const timescale = plan.profile.fps * ticksPerFrame;
  const work = await mkdtemp(join(tmpdir(), "sciencemotion-shot-cut-edit-"));
  try {
    const inputs = [], expected = [], filters = [];
    for (const [i, entry] of entries.entries()) {
      const path = join(work, "retained-" + i + ".mp4");
      await writeFile(path, entry.videoBytes, { signal: deadline });
      inputs.push("-threads", "1", "-i", path);
      const original = await frameHashes(path, plan, deadline);
      if (original.length !== entry.segment.media.frameCount)
        fail("FRAMES", "A retained input no longer decodes to its declared frame count.");
      const { startFrame, durationFrames } = plan.spans[i].trim, endFrame = startFrame + durationFrames;
      expected.push(original.slice(startFrame, endFrame));
      filters.push("[" + i + ":v:0]trim=start_frame=" + startFrame + ":end_frame=" + endFrame +
        ",setpts=PTS-STARTPTS[span" + i + "]");
    }
    const pads = entries.map((_, i) => "[span" + i + "]").join("");
    filters.push(pads + "concat=n=" + entries.length + ":v=1:a=0,settb=expr=1/" + timescale +
      ",setpts=N*" + ticksPerFrame + "[cut]");
    const output = join(work, "edit.mp4");
    await run("ffmpeg", [...ffmpegBase, ...inputs, "-filter_complex_threads", "1", "-filter_complex", filters.join(";"),
      "-map", "[cut]", "-map_metadata", "-1", "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast",
      "-qp", "0", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", "-enc_time_base", "1:" + timescale,
      "-tag:v", "avc1", "-movflags", "+faststart", "-video_track_timescale", String(timescale),
      // PTS alone does not assign the final packet's duration after concat at 24 fps.
      // Set the native tick duration without inserting frames or moving their timestamps.
      "-movie_timescale", String(timescale), "-bsf:v", "setts=duration=" + ticksPerFrame, output], childOptions(deadline));
    await verifyCutClock(output, plan, timescale, deadline, "avc1");
    const actual = await frameHashes(output, plan, deadline);
    assertShotCutFrames(plan, expected, actual);
    const bytes = await readFile(output, { signal: deadline });
    const witness = (frame: number) => ({ ...locatePlacedFrame(plan, frame), rgbHash: actual[frame] });
    const seams = plan.spans.slice(1).map(({ output: span }) =>
      ({ before: witness(span.startFrame - 1), after: witness(span.startFrame) }));
    const media: ShotCutEditReport["media"] = {
      mediaType: "video/mp4", codec: "h264", sampleEntry: "avc1", pixelFormat: "yuv420p", silent: true,
      contentHash: sha(bytes), sizeBytes: bytes.length, frameCount: actual.length,
      durationSeconds: plan.durationFrames / plan.profile.fps, timescale,
    };
    return { bytes, media, seams, rgbFrameHashes: actual };
  } catch (error) {
    deadline.throwIfAborted();
    if (error instanceof ShotCutError) throw error;
    fail("MEDIA", error instanceof Error ? error.message : "Unable to assemble the verified shot cut edit.");
  } finally { await rm(work, { recursive: true, force: true }); }
}

/** Decode exact local selections and encode losslessly, so trims do not depend on source keyframes. */
export async function assembleShotCutEdit(
  store: Pick<RetainedShotSegmentStore, "read">, edit: readonly ShotCutEditEntry[], signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; report: ShotCutEditReport }> {
  const request = copyEditEntries(edit, 2);
  const deadline = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
  const entries = await readCutSources(store, request.map(entry => entry.segmentId), deadline);
  const plan = planShotCutEdit(entries, request);
  const { bytes, media, seams, rgbFrameHashes } = await encodeVerifiedEdit(entries, plan, deadline);
  return { bytes, report: { plan, media, verification: {
    mode: "lossless-reencode", allDecodedFramesMatch: true, rgbFrameHashes, seam: seams[0],
  } } };
}

export async function assembleMultiEngineShotCut(
  store: Pick<RetainedShotSegmentStore, "read">, edit: readonly ShotCutEditEntry[], signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; report: MultiEngineShotCutReport }> {
  const request = copyEditEntries(edit, 3);
  const deadline = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
  const entries = await readCutSources(store, request.map(entry => entry.segmentId), deadline);
  const plan = planMultiEngineShotCut(entries, request);
  const { bytes, media, seams, rgbFrameHashes } = await encodeVerifiedEdit(entries, plan, deadline);
  return { bytes, report: { plan, media, verification: {
    mode: "lossless-reencode", allDecodedFramesMatch: true, rgbFrameHashes, seams: [seams[0], seams[1]],
  } } };
}
