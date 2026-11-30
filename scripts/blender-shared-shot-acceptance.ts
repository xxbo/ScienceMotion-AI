import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PNG } from "pngjs";
import type { RenderJobRecord } from "../src/contracts/render-job";
import { BlenderRuntimeError, runBlenderSharedShot } from "../src/platform/blender-runtime";
import { hashProject, type ProjectSnapshot } from "../src/platform/project-snapshots";
import { validateJobRecord } from "../src/platform/render-job-validation";
import { prepareBlenderSharedShot } from "../src/renderers/blender/blender-shared-scene";
import { measureThreeCameraVideo, projectThreeCameraBounds, threeCameraRange as range, threeStudyProjectId as projectId } from "./fixtures/three-camera-shot";
import { inspectThreePixels, threeProfile as profile } from "./fixtures/three-scene-pixels";

const { values } = parseArgs({ options: {
  blender: { type: "string", default: "/usr/bin/blender" },
  "cgroup-parent": { type: "string" }, "local-smoke": { type: "boolean", default: false },
} });
const binary = values.blender, cgroupParent = values["cgroup-parent"], local = values["local-smoke"];
assert.equal(process.platform, "linux");
assert.ok(isAbsolute(binary), "Pass an absolute --blender path");
assert.ok(local ? !cgroupParent : cgroupParent && isAbsolute(cgroupParent),
  "Pass a delegated --cgroup-parent, or explicitly use --local-smoke");

const root = resolve("out/blender-shared-shot"), reference = resolve("out/three-camera-motion");
const anchors = [6, 23, 47] as const;
const outputFiles = ["snapshot.json", "shot-input.json", "blender.mp4", "three.mp4",
  ...anchors.flatMap(frame => [`blender-${frame}.png`, `three-${frame}.png`])];
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const { width, height, fps } = profile, { startFrame, durationFrames } = range;
const referenceRenderer = { id: "three-js-project-graph", version: "1.1.0" };
const ffmpeg = ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe", "-threads", "1"];
let scratch: string | undefined;
const evidence: Record<string, unknown> = {
  schemaVersion: "1.0.0", status: "running", assurance: local ? "local-process-smoke" : "delegated-cgroup-v2",
  profile, range,
};
await mkdir(root, { recursive: true });
for (const name of outputFiles) await rm(join(root, name), { force: true });

type ReferenceReport = {
  checkout: string;
  status: string;
  renderer: typeof referenceRenderer;
  snapshot: RenderJobRecord["input"]["snapshot"];
  profile: typeof profile;
  range: typeof range;
  video: { file: string; job: RenderJobRecord; media: { rgbHash: string } };
  previews: Array<{ file: string; job: RenderJobRecord; rgbaHash: string }>;
};

type Box = [left: number, top: number, right: number, bottom: number];
type Shapes = { box: Box; sphere: Box };
const distance = (a: readonly number[], b: readonly number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

function checkClock(path: string) {
  const q = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_frames", "-show_entries",
    "stream=codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,nb_frames,time_base,start_pts,duration_ts:frame=best_effort_timestamp",
    "-of", "json", path], { encoding: "utf8", timeout: 15000 })) as {
      streams: Record<string, unknown>[];
      frames: Array<{ best_effort_timestamp: number }>;
    };
  assert.equal(q.streams.length, 1);
  const s = q.streams[0];
  assert.deepEqual([s.codec_type, s.codec_name, s.pix_fmt, s.width, s.height, s.avg_frame_rate, Number(s.nb_frames), s.start_pts],
    ["video", "h264", "yuv420p", width, height, "24/1", durationFrames, 0]);
  const timeBase = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(s.time_base));
  assert.ok(timeBase);
  const ticks = BigInt(timeBase[1]) * BigInt(fps), denominator = BigInt(timeBase[2]);
  assert.equal(BigInt(Number(s.duration_ts)) * ticks, BigInt(durationFrames) * denominator);
  assert.equal(q.frames.length, durationFrames);
  q.frames.forEach(({ best_effort_timestamp: pts }, i) => {
    assert.ok(Number.isSafeInteger(pts));
    assert.equal(BigInt(pts) * ticks, BigInt(i) * denominator);
  });
  return { frameCount: durationFrames, startPts: 0, durationSeconds: durationFrames / fps, timeBase: String(s.time_base) };
}

function readRgb(path: string) {
  const frameBytes = width * height * 3;
  const rgb = execFileSync("ffmpeg", [...ffmpeg, "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough",
    "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
  { timeout: 20000, maxBuffer: frameBytes * durationFrames + 1024 });
  assert.equal(rgb.length, frameBytes * durationFrames);
  return { rgb, frameBytes };
}

function compare(blender: Shapes, three: Shapes) {
  const box = distance(blender.box, three.box), sphere = distance(blender.sphere, three.sphere);
  assert.ok(Math.max(box, sphere) <= 7, `Decoder silhouette disagreement (box ${box}px, sphere ${sphere}px)`);
  return { box, sphere };
}

async function checkedReference(job: RenderJobRecord, snapshot: ReferenceReport["snapshot"],
  render: RenderJobRecord["input"]["render"], file: string, type: "image/png" | "video/mp4") {
  validateJobRecord(job);
  const bytes = await readFile(join(reference, file)), hash = sha(bytes);
  assert.deepEqual([job.state, job.outcomeUnknown, job.input.projectId, job.input.snapshot, job.input.renderer, job.input.profile, job.input.render],
    ["succeeded", false, projectId, snapshot, referenceRenderer, profile, render]);
  assert.deepEqual(job.result, { jobId: job.id, inputHash: job.inputHash, artifactId: "sha256:" + hash, contentHash: hash,
    sizeBytes: bytes.length, mediaType: type, rendererId: referenceRenderer.id, rendererVersion: referenceRenderer.version });
  return bytes;
}

try {
  scratch = await mkdtemp(join(tmpdir(), "sciencemotion-blender-shared-"));
  const work = scratch, checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  evidence.checkout = checkout;
  const [snapshotBytes, referenceBytes] = await Promise.all(["snapshot.json", "evidence.json"].map(name => readFile(join(reference, name))));
  const snapshot = JSON.parse(snapshotBytes.toString("utf8")) as ProjectSnapshot;
  const report = JSON.parse(referenceBytes.toString("utf8")) as ReferenceReport;
  const binding = { id: snapshot.id, revisionId: snapshot.document.revisions.at(-1)!.id, contentHash: hashProject(snapshot.document) };
  assert.deepEqual([report.checkout, report.status, report.snapshot, report.renderer, report.profile, report.range, report.video.file,
    snapshot.id, snapshot.projectId, snapshot.contentHash],
  [checkout, "passed", binding, referenceRenderer, profile, range, "camera-motion.mp4",
    "three-camera-motion-v1", projectId, binding.contentHash]);
  const threeVideo = await checkedReference(report.video.job, binding, { operation: "video", ...range }, report.video.file, "video/mp4");
  const threeFile = join(reference, report.video.file), threeClock = checkClock(threeFile);
  const three = measureThreeCameraVideo(threeFile);
  assert.equal(three.rgbHash, report.video.media.rgbHash);
  evidence.source = { projectId, snapshot: binding, snapshotBytesHash: sha(snapshotBytes), referenceEvidenceHash: sha(referenceBytes) };

  const request = { project: snapshot.document, revisionId: binding.revisionId, snapshotHash: binding.contentHash, profile, ...range };
  assert.throws(() => prepareBlenderSharedShot({ ...request, snapshotHash: "0".repeat(64) }), { code: "THREE_STATIC_INVALID_SNAPSHOT" });
  const input = prepareBlenderSharedShot(request), inputBytes = Buffer.from(JSON.stringify(input));
  evidence.inputHash = sha(inputBytes);
  const rendered = await runBlenderSharedShot(input, { binary, cgroupParent, temporaryDirectory: work, cpuTimeMs: 90_000, timeoutMs: 105_000 });
  const runtime = rendered.evidence, frames = rendered.frames;
  evidence.runtime = runtime;
  assert.deepEqual([runtime.inputHash, runtime.width, runtime.height, runtime.fps, runtime.frameCount],
    [evidence.inputHash, width, height, fps, durationFrames]);
  assert.deepEqual([runtime.version, runtime.headless, runtime.offline, runtime.networkInterfaces, runtime.engine, runtime.device, runtime.threads,
    runtime.resources.enforcement, runtime.cleanup.descendantsReaped, runtime.cleanup.workDirectoryRemoved, runtime.cleanup.cgroupRemoved],
  ["4.3.2", true, true, ["lo"], "CYCLES", "CPU", 1, local ? "rlimit-cpu" : "cgroup-v2", true, true, local ? null : true]);
  if (cgroupParent) assert.deepEqual([runtime.networkMode, runtime.resources.cpuMax, runtime.resources.memoryBytes, runtime.resources.memorySwapMax],
    ["inherited", "100000 100000", 2147483648, "0"]);
  assert.deepEqual(await readFile(join(reference, report.video.file)), threeVideo);
  assert.deepEqual(await readFile(join(reference, "snapshot.json")), snapshotBytes);
  assert.equal(frames.length, durationFrames);
  for (const [i, row] of frames.entries()) {
    assert.equal(row.frame, startFrame + i);
    assert.equal(row.sha256, sha(row.png));
    await writeFile(join(work, `frame-${i}.png`), row.png);
  }
  const mp4 = join(work, "blender.mp4");
  execFileSync("ffmpeg", [...ffmpeg, "-framerate", String(fps), "-start_number", "0", "-i", join(work, "frame-%d.png"),
    "-map", "0:v:0", "-frames:v", String(durationFrames), "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-threads", "1",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-video_track_timescale", "24000", "-movie_timescale", "24000", mp4], { timeout: 12000 });
  const blenderClock = checkClock(mp4), { rgb, frameBytes } = readRgb(mp4);
  const comparisons = Array.from({ length: durationFrames }, (_, i) => {
    const frame = startFrame + i, predicted = projectThreeCameraBounds(frame), threePixels = three.frames[i].pixels;
    const blender = inspectThreePixels(rgb.subarray(i * frameBytes, (i + 1) * frameBytes), 3, frame, predicted);
    return { outputFrame: i, sourceFrame: frame, predicted, blender, three: threePixels, crossEngine: compare(blender, threePixels) };
  });
  evidence.frames = comparisons;
  // The same geometry at the wrong ordinal cannot pass as a correct camera sample.
  assert.throws(() => inspectThreePixels(rgb.subarray(0, frameBytes), 3, 23, projectThreeCameraBounds(23)), /differ from projected/);
  assert.deepEqual(report.previews.map(item => item.file), anchors.map(frame => `preview-${frame}.png`));
  const previews = [];
  for (const [i, frame] of anchors.entries()) {
    const before = report.previews[i], sceneFrame = frame - startFrame;
    const threePng = await checkedReference(before.job, binding, { operation: "preview", frame }, before.file, "image/png");
    const blenderPng = frames[sceneFrame].png, t = PNG.sync.read(threePng), b = PNG.sync.read(Buffer.from(blenderPng));
    assert.deepEqual([t.width, t.height, b.width, b.height], [width, height, width, height]);
    assert.equal(sha(t.data), before.rgbaHash);
    const predicted = projectThreeCameraBounds(frame), threePixels = inspectThreePixels(t.data, 4, frame, predicted);
    const blenderPixels = inspectThreePixels(b.data, 4, frame, predicted);
    const crossEngine = compare(blenderPixels, threePixels);
    for (const shape of ["box", "sphere"] as const)
      assert.ok(distance(blenderPixels[shape], comparisons[sceneFrame].blender[shape]) <= 3);
    previews.push({ frame, blenderHash: sha(blenderPng), threeHash: sha(threePng), crossEngine, blenderPng, threePng });
  }
  const blenderVideo = await readFile(mp4);
  const maximum = Math.max(...comparisons.flatMap(row => [row.crossEngine.box, row.crossEngine.sphere]));
  evidence.blender = { renderer: { id: "blender-shared-shot", version: "1.0.0" }, file: "blender.mp4",
    contentHash: sha(blenderVideo), sizeBytes: blenderVideo.length, decodedRgbHash: sha(rgb), clock: blenderClock };
  evidence.three = { renderer: referenceRenderer, file: "three.mp4", contentHash: sha(threeVideo), sizeBytes: threeVideo.length,
    decodedRgbHash: three.rgbHash, clock: threeClock, job: report.video.job };
  evidence.previews = previews.map(({ blenderPng, threePng, ...entry }) => entry);
  evidence.controls = { staleSnapshotRejected: true, wrongFrameRejected: true, originalBytesUnchanged: true };
  evidence.maxDecodedEdgeDeltaPx = maximum;
  await Promise.all([
    writeFile(join(root, "snapshot.json"), snapshotBytes), writeFile(join(root, "shot-input.json"), inputBytes),
    writeFile(join(root, "blender.mp4"), blenderVideo), writeFile(join(root, "three.mp4"), threeVideo),
    ...previews.flatMap(({ frame, blenderPng, threePng }) => [
      writeFile(join(root, `blender-${frame}.png`), blenderPng), writeFile(join(root, `three-${frame}.png`), threePng),
    ]),
  ]);
  evidence.status = "passed";
  console.log(`Verified 42 decoded frames at 24 fps (1.75 s), corresponding to source frames [6, 48).`);
  console.log(`Compared both engines and independent pinhole projections. Maximum decoded silhouette edge delta: ${maximum}px.`);
  console.log("Verified the three paired previews, exact presentation clocks, rejected stale snapshot and wrong camera frame. Original Three.js bytes were unchanged.");
} catch (err) {
  evidence.status = "failed";
  evidence.failure = err instanceof Error ? err.stack : String(err);
  if (err instanceof BlenderRuntimeError) evidence.runtimeError = { code: err.code, details: err.details };
  throw err;
} finally {
  try { await writeFile(join(root, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n"); }
  finally { if (scratch) await rm(scratch, { recursive: true, force: true }); }
}
