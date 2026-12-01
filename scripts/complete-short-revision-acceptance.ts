import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";
import type { CreativeDeliveryReport, DeliverySnapshot } from "../src/contracts/creative-delivery";
import type { CreativeHost, CreativeSession, SnapshotReceipt } from "../src/contracts/creative-host";
import type { TimelineInspectionReport } from "../src/contracts/inspection";
import type { ProjectDocument } from "../src/contracts/project";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { verifyCreativeDelivery } from "../src/platform/creative-delivery";
import { openCreativeHost } from "../src/platform/creative-host";
import { hashProject, type ProjectSnapshot } from "../src/platform/project-snapshots";
import { readVerifiedJobArtifact } from "../src/platform/render-job-output";
import { readPcmWav, MAX_WAV_BYTES } from "../src/platform/wav-input";
import { buildProjectRenderModel } from "../src/renderers/remotion/project-render-model";
import { verifyShortAudio } from "./fixtures/p26d-audio-evidence";
import {
  buildCompleteShort, createShortSources, reviseCompleteShort, shortAudio, shortCaptionRegion, shortCaptions, shortClips, shortProfile,
  shortProjectId, shortRevision, shortScenes, shortToolIds, shortVisualWitness,
} from "./fixtures/p26d-complete-short";

const output = resolve("out/complete-short-revision");
const outputFiles = ["evidence.json", "baseline.mp4", "revised.mp4", "baseline-snapshot.json", "revised-snapshot.json",
  "baseline-detail.png", "revised-detail.png", "narration.wav", "background.wav"];
await mkdir(output, { recursive: true });
await Promise.all(outputFiles.map(name => rm(join(output, name), { force: true })));
const root = await mkdtemp(join(tmpdir(), "sciencemotion-complete-short-"));
const directory = join(root, "workspace"), artifacts = new FileSystemArtifactStore(join(directory, "artifacts"));
const { width, height, fps, durationFrames } = shortProfile, profile = { width, height, fps };
const range = { startFrame: 0, durationFrames };
const frameBytes = width * height * 3, sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const durationSeconds = durationFrames / fps;
const visualPolicy = { backgroundTolerance: 12, captionThreshold: 210, captionMinInk: 50, minCaptionIoU: .88,
  materialDelta: 28, codecMargin: 16, maxOutsideMeanDelta: .25, maxOutsideMaterialFraction: .001, minRevisedPixels: 100 };
const editScene = shortScenes.find(scene => scene.id === shortRevision.sceneId)!;
const detailFrame = Math.floor((editScene.startFrame + editScene.endFrame - 1) / 2);
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", projectId: shortProjectId, profile,
  range, durationSeconds, scenes: shortScenes, captions: shortCaptions, plannedRevision: shortRevision, visualPolicy };
let host: CreativeHost | undefined, callCount = 0;

const save = (file: string, json: unknown) => writeFile(join(output, file), JSON.stringify(json, null, 2) + "\n");

async function invoke<T>(session: CreativeSession, toolId: string, input: unknown): Promise<T> {
  const manifest = await session.manifest(toolId);
  assert.ok(manifest, "Expected enabled tool " + toolId);
  const result = await session.invoke({ toolId, toolVersion: manifest.version, input, runId: "p2-6-d-complete-short",
    callId: String(++callCount) });
  assert.ok(result.ok, toolId + " " + JSON.stringify(result.diagnostics));
  return result.output as T;
}

const approval = (snapshot: ProjectSnapshot): DeliverySnapshot =>
  ({ id: snapshot.id, revisionId: snapshot.document.revisions.at(-1)!.id, contentHash: snapshot.contentHash });

async function snapshot(session: CreativeSession, snapshotId: string, revisionId: string) {
  const saved = await invoke<SnapshotReceipt>(session, "project.snapshot.save", { snapshotId, revisionId });
  const retained = await invoke<ProjectSnapshot>(session, "project.snapshot.inspect", { snapshotId });
  assert.deepEqual([retained.projectId, retained.id, retained.document.revisions.at(-1)?.id, retained.contentHash],
    [shortProjectId, snapshotId, revisionId, saved.contentHash]);
  assert.equal(hashProject(retained.document), saved.contentHash);
  return retained;
}

async function timeline(session: CreativeSession, retained: ProjectSnapshot) {
  const report = await invoke<TimelineInspectionReport>(session, "inspect.timeline",
    { snapshotId: retained.id, requireNarrationForCaptions: true });
  const { snapshotId, snapshotHash, revisionId, ...layout } = report;
  assert.deepEqual([snapshotId, snapshotHash, revisionId], [retained.id, retained.contentHash, approval(retained).revisionId]);
  assert.deepEqual([report.fps, report.sequenceFrames, report.range], [fps, durationFrames, { startFrame: 0, endFrame: durationFrames }]);
  assert.equal(report.outcome, "no-issues-detected");
  assert.deepEqual(report.issues, []);
  assert.equal(report.coverage.requireNarrationForCaptions, true);
  return layout;
}

function assertOnlyLabelRevised(baseline: ProjectDocument, revised: ProjectDocument) {
  const before = structuredClone(baseline), after = structuredClone(revised);
  const textOf = (doc: ProjectDocument) =>
    doc.nodes.find(node => node.id === shortRevision.nodeId)?.components.find(component => component.kind === "text")?.data;
  const initial = textOf(before), final = textOf(after);
  assert.ok(initial && final);
  assert.deepEqual([initial.text, final.text], [shortRevision.previousText, shortRevision.revisedText]);
  assert.notEqual(initial.text, final.text);
  assert.equal(after.revisions.length, before.revisions.length + 1);
  assert.deepEqual(after.revisions.slice(0, -1), before.revisions);
  after.revisions = before.revisions;
  after.project.updatedAt = before.project.updatedAt;
  final.text = initial.text;
  assert.deepEqual(after, before, "Revision changed canonical fields beyond the one label and revision bookkeeping");

  // Compare all authored frame projections, independently of H.264 quantization.
  let changedFrames = 0;
  for (let frame = 0; frame < durationFrames; frame++) {
    const a = buildProjectRenderModel(baseline, frame), b = buildProjectRenderModel(revised, frame);
    const scene = shortScenes.find(scene => frame >= scene.startFrame && frame < scene.endFrame);
    const cue = shortCaptions.find(cue => frame >= cue.startFrame && frame < cue.startFrame + cue.durationFrames);
    assert.ok(scene);
    assert.equal(a.sceneId, scene.id);
    assert.deepEqual(a.caption, cue);
    assert.ok(a.diagnostics.every(diagnostic => diagnostic.level !== "error"));
    if (scene.id === shortRevision.sceneId) {
      const label = b.elements.find(element => element.id === shortRevision.nodeId);
      assert.equal(label?.text, shortRevision.revisedText);
      assert.equal(a.elements.find(element => element.id === shortRevision.nodeId)?.text, shortRevision.previousText);
      label!.text = shortRevision.previousText;
      changedFrames++;
    }
    assert.deepEqual(b, a, "Unexpected projected edit at frame " + frame);
  }
  assert.equal(changedFrames, editScene.endFrame - editScene.startFrame);
  return changedFrames;
}

async function saveDelivery(label: "baseline" | "revised", report: CreativeDeliveryReport, expected: DeliverySnapshot) {
  const { job, decoded } = report.video;
  assert.deepEqual([report.snapshot, report.range, report.profile], [expected, range, profile]);
  assert.deepEqual(job.input.snapshot, expected);
  assert.deepEqual(job.input.render, { operation: "video", ...range });
  assert.equal(job.state, "succeeded");
  assert.ok(job.result);
  const data = await readVerifiedJobArtifact(artifacts, job.result);
  assert.ok(data);
  const file = label + ".mp4", path = join(output, file);
  assert.equal(job.result.artifactId, "sha256:" + sha(data));
  await writeFile(path, data);
  assert.deepEqual([decoded.codec, decoded.frames, decoded.durationSeconds], ["h264", durationFrames, durationSeconds]);
  assert.ok(decoded.audio);
  assert.deepEqual([decoded.audio.codec, decoded.audio.channels, decoded.audio.sampleRate], ["aac", 2, 48_000]);
  return { file, path, inputHash: job.inputHash, artifactId: job.result.artifactId, report };
}

async function renderDetail(session: CreativeSession, retained: ProjectSnapshot, label: "baseline" | "revised") {
  const { artifactId } = await invoke<{ artifactId: string }>(session, "render.preview", { snapshotId: retained.id, frame: detailFrame });
  const bytes = await artifacts.read(artifactId);
  assert.ok(bytes && artifactId === "sha256:" + sha(bytes));
  const file = label + "-detail.png";
  await writeFile(join(output, file), bytes);
  const decoded = PNG.sync.read(Buffer.from(bytes));
  assert.deepEqual([decoded.width, decoded.height], [width, height]);
  return { file, artifactId, frame: detailFrame, decoded };
}

type Region = { x: number; y: number; width: number; height: number };
const contains = (region: Region, x: number, y: number, margin = 0) =>
  x >= region.x - margin && y >= region.y - margin && x < region.x + region.width + margin && y < region.y + region.height + margin;

function comparePreviews(a: PNG, b: PNG) {
  let changed = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    if ([0, 1, 2, 3].some(k => a.data[i + k] !== b.data[i + k])) {
      assert.ok(contains(shortRevision.region, x, y), "Lossless preview changed outside the revised label");
      changed++;
    }
  }
  assert.ok(changed > visualPolicy.minRevisedPixels, "The revised label did not visibly change");
  return changed;
}

const ffmpegArgs = (path: string) =>
  ["-v", "error", "-xerror", "-nostdin", "-threads", "1", "-protocol_whitelist", "file,pipe", "-i", path];

/** Decode sequential RGB frames without retaining either movie's raw-video buffer. */
async function* decodedFrames(path: string): AsyncGenerator<Buffer> {
  const child = spawn("ffmpeg", [...ffmpegArgs(path), "-map", "0:v:0", "-threads", "1", "-c:v", "rawvideo",
    "-pix_fmt", "rgb24", "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"],
  { stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(60_000), killSignal: "SIGKILL" });
  let stderr = "", error: Error | undefined;
  child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-2048); });
  child.on("error", cause => { error = cause; });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  try {
    let bytes = Buffer.allocUnsafe(frameBytes), used = 0, frames = 0;
    for await (const chunk of child.stdout) {
      for (let pos = 0; pos < chunk.length;) {
        const count = Math.min(chunk.length - pos, frameBytes - used);
        chunk.copy(bytes, used, pos, pos + count);
        used += count; pos += count;
        if (used === frameBytes) {
          assert.ok(++frames <= durationFrames);
          yield bytes;
          bytes = Buffer.allocUnsafe(frameBytes); used = 0;
        }
      }
    }
    const code = await closed;
    assert.equal(code, 0, error?.message ?? stderr);
    assert.equal(used, 0, "Truncated RGB frame");
    assert.equal(frames, durationFrames, "Incorrect decoded frame count");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

function verifyFrameClock(path: string) {
  const { streams, frames } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe",
    "-show_frames", "-show_entries", "stream=codec_type,time_base,start_pts:frame=media_type,best_effort_timestamp",
    "-of", "json", path], { encoding: "utf8", timeout: 20_000, maxBuffer: 1024 * 1024 })) as {
      streams: { codec_type: string; time_base: string; start_pts: number }[];
      frames: { media_type: string; best_effort_timestamp: number }[];
    };
  const video = streams.find(stream => stream.codec_type === "video"), audio = streams.find(stream => stream.codec_type === "audio");
  assert.ok(video && audio);
  const [n, d] = video.time_base.split("/").map(Number), tick = n / d;
  const pts = frames.filter(frame => frame.media_type === "video").map(frame => frame.best_effort_timestamp);
  const firstDecodedAudioPts = frames.find(frame => frame.media_type === "audio")?.best_effort_timestamp;
  assert.ok(Number.isFinite(tick) && tick > 0);
  assert.deepEqual([streams.length, video.start_pts, pts.length, pts[0]], [2, 0, durationFrames, 0]);
  assert.deepEqual([audio.start_pts, firstDecodedAudioPts, audio.time_base], [0, 0, "1/48000"]);
  for (const [i, value] of pts.entries()) {
    assert.ok(Number.isSafeInteger(value) && Math.abs(value * tick - i / fps) <= tick + 1e-12);
  }
  return { timeBase: video.time_base, pts, audioTimeBase: audio.time_base, firstDecodedAudioPts };
}

async function verifyPictures(baseline: string, revised: string) {
  const a = decodedFrames(baseline), b = decodedFrames(revised);
  const aHash = createHash("sha256"), bHash = createHash("sha256");
  let minimumCaptionIoU = 1, maximumOutsideMeanDelta = 0, maximumOutsideMaterialFraction = 0, minimumRevisedPixels = Infinity;
  const observations = [];
  const witness = (shortVisualWitness.y * width + shortVisualWitness.x) * 3;
  try {
    for (let frame = 0; frame < durationFrames; frame++) {
      const [one, two] = await Promise.all([a.next(), b.next()]);
      assert.ok(!one.done && !two.done);
      const before = one.value, after = two.value;
      aHash.update(before); bHash.update(after);
      const scene = shortScenes.find(scene => frame >= scene.startFrame && frame < scene.endFrame)!;
      const cue = shortCaptions.find(cue => frame >= cue.startFrame && frame < cue.startFrame + cue.durationFrames);
      for (const rgb of [before, after]) {
        const errors = (color: readonly number[]) => color.map((value, c) => Math.abs(rgb[witness + c] - value));
        const distance = (color: readonly number[]) => errors(color).reduce((total, delta) => total + delta, 0);
        assert.ok(errors(scene.background).every(delta => delta <= visualPolicy.backgroundTolerance));
        assert.ok(shortScenes.every(other => other.id === scene.id || distance(other.background) > distance(scene.background)),
          "Wrong shot color at frame " + frame);
      }
      const inside = scene.id === shortRevision.sceneId;
      let inkA = 0, inkB = 0, intersection = 0, union = 0, materialInside = 0, materialOutside = 0, changeOutside = 0, countOutside = 0;
      for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 3) {
        if (contains(shortCaptionRegion, x, y)) {
          const visible = (rgb: Buffer) => rgb[i] >= visualPolicy.captionThreshold && rgb[i + 1] >= visualPolicy.captionThreshold && rgb[i + 2] >= visualPolicy.captionThreshold;
          const inkBefore = visible(before), inkAfter = visible(after);
          inkA += +inkBefore; inkB += +inkAfter; intersection += +(inkBefore && inkAfter); union += +(inkBefore || inkAfter);
        }
        const dr = Math.abs(before[i] - after[i]), dg = Math.abs(before[i + 1] - after[i + 1]), db = Math.abs(before[i + 2] - after[i + 2]);
        const material = Math.max(dr, dg, db) >= visualPolicy.materialDelta;
        if (inside && contains(shortRevision.region, x, y, visualPolicy.codecMargin)) materialInside += +material;
        else { materialOutside += +material; changeOutside += dr + dg + db; countOutside++; }
      }
      if (cue) {
        assert.ok(inkA >= visualPolicy.captionMinInk && inkB >= visualPolicy.captionMinInk, "Missing caption at frame " + frame);
        const iou = intersection / union;
        assert.ok(iou >= visualPolicy.minCaptionIoU, "Caption pixels changed at frame " + frame + " (IoU " + iou + ")");
        minimumCaptionIoU = Math.min(minimumCaptionIoU, iou);
      } else {
        assert.equal(union, 0, "Unexpected caption ink at frame " + frame);
      }
      const outsideMeanDelta = changeOutside / (countOutside * 3), outsideMaterialFraction = materialOutside / countOutside;
      assert.ok(outsideMeanDelta <= visualPolicy.maxOutsideMeanDelta && outsideMaterialFraction <= visualPolicy.maxOutsideMaterialFraction,
        "Nonlocal RGB differences at frame " + frame + " " + JSON.stringify({ outsideMeanDelta, outsideMaterialFraction }));
      maximumOutsideMeanDelta = Math.max(maximumOutsideMeanDelta, outsideMeanDelta);
      maximumOutsideMaterialFraction = Math.max(maximumOutsideMaterialFraction, outsideMaterialFraction);
      if (inside) {
        assert.ok(materialInside >= visualPolicy.minRevisedPixels, "Label did not visibly change at frame " + frame);
        minimumRevisedPixels = Math.min(minimumRevisedPixels, materialInside);
      }
      observations.push({ frame, sceneId: scene.id, captionId: cue?.id ?? null, captionInk: [inkA, inkB],
        revisedPixels: materialInside, outsideMeanDelta, outsideMaterialFraction });
    }
    const end = await Promise.all([a.next(), b.next()]);
    assert.ok(end.every(x => x.done), "Decoded too many RGB frames");
  } finally {
    await Promise.allSettled([a.return(undefined), b.return(undefined)]);
  }
  return { baselineRgbHash: aHash.digest("hex"), revisedRgbHash: bHash.digest("hex"), minimumCaptionIoU,
    maximumOutsideMeanDelta, maximumOutsideMaterialFraction, minimumRevisedPixels, observations };
}

function readPcm(path: string, report: CreativeDeliveryReport) {
  const audio = report.video.decoded.audio!;
  const pcm = execFileSync("ffmpeg", [...ffmpegArgs(path), "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"],
    { timeout: 20_000, maxBuffer: Math.ceil(durationSeconds * audio.sampleRate + 1025) * 4 + 8192 });
  assert.equal(pcm.length, audio.samples * audio.channels * 2);
  assert.equal(sha(pcm), audio.pcmHash);
  return pcm;
}

try {
  evidence.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const sources = await createShortSources(root);
  assert.equal(sources.length, 2);
  // Run both production delivery jobs on one live Host so the comparison isolates the snapshot revision.
  host = await openCreativeHost({ directory, assetImports: sources });
  const editor = host.createSession({ projectId: shortProjectId, permissions: ["project.read", "project.write",
    "snapshot.read", "snapshot.write", "artifact.read", "artifact.write"],
  toolIds: [...shortToolIds, "project.snapshot.save", "project.snapshot.inspect", "inspect.timeline", "render.preview", "render.video"] });
  const edit = <T,>(toolId: string, input: unknown) => invoke<T>(editor, toolId, input);
  const built = await buildCompleteShort(edit);
  const baseline = await snapshot(editor, "complete-short-baseline", built.revisionId);
  await save("baseline-snapshot.json", baseline);
  const baselineLayout = await timeline(editor, baseline);
  const before = await saveDelivery("baseline", await verifyCreativeDelivery(editor, artifacts,
    { approved: approval(baseline), maxPreviewFrames: 1, timeoutMs: 135_000 }), approval(baseline));
  const beforeDetail = await renderDetail(editor, baseline, "baseline");

  const changed = await reviseCompleteShort(edit, built.revisionId);
  assert.notEqual(changed.revisionId, built.revisionId);
  const revised = await snapshot(editor, "complete-short-revised", changed.revisionId);
  assert.notEqual(revised.contentHash, baseline.contentHash);
  await save("revised-snapshot.json", revised);
  const revisedLayout = await timeline(editor, revised);
  assert.deepEqual(baselineLayout, revisedLayout);
  const projectedLabelFrames = assertOnlyLabelRevised(baseline.document, revised.document);
  const after = await saveDelivery("revised", await verifyCreativeDelivery(editor, artifacts,
    { approved: approval(revised), maxPreviewFrames: 1, timeoutMs: 135_000 }), approval(revised));
  const afterDetail = await renderDetail(editor, revised, "revised");
  assert.notEqual(before.artifactId, after.artifactId);
  assert.notEqual(before.inputHash, after.inputHash);
  const detailChangedPixels = comparePreviews(beforeDetail.decoded, afterDetail.decoded);

  const inputs = [], retained = new Map<string, Buffer>();
  for (const role of ["narration", "background"] as const) {
    const matching = shortClips.filter(row => row.role === role);
    assert.equal(matching.length, role === "narration" ? 3 : 1);
    const assetId = matching[0].clip.assetId;
    assert.ok(matching.every(row => row.clip.assetId === assetId));
    const asset = baseline.document.assets.find(asset => asset.id === assetId);
    assert.ok(asset && typeof asset.contentHash === "string");
    const artifactId = "sha256:" + asset.contentHash;
    const bytes = await artifacts.read(artifactId);
    assert.ok(bytes && artifactId === "sha256:" + sha(bytes));
    const source = sources.find(source => source.mediaType === "audio/wav" && source.sourceId === shortAudio[role].sourceId);
    assert.ok(source, "Missing approved source for " + role);
    assert.deepEqual(Buffer.from(bytes), await readFile(source.path));
    const info = readPcmWav(bytes), file = role + ".wav";
    assert.deepEqual([info.channels, info.sampleRate], [role === "narration" ? 1 : 2, shortAudio[role].sampleRate]);
    const actual = baselineLayout.intervals.filter(interval => interval.kind === role);
    assert.deepEqual(actual, matching.map(({ clip }) => ({ kind: role, clipId: clip.id, assetId, artifactId,
      sourceStartFrame: clip.inFrame ?? 0, startFrame: clip.startFrame, endFrame: clip.startFrame + clip.durationFrames, gain: clip.gain ?? 1 })));
    for (const row of matching) {
      const track = baseline.document.tracks?.find(track => track.id === row.trackId);
      assert.ok(track?.kind === "audio" && track.audioRole === role && track.clipIds.includes(row.clip.id));
    }
    await writeFile(join(output, file), bytes);
    retained.set(assetId, Buffer.from(bytes));
    inputs.push({ role, assetId, artifactId, sha256: sha(bytes), file, bytes: bytes.length, info, attribution: source.attribution });
  }
  assert.ok(inputs.reduce((size, input) => size + input.bytes, 0) <= MAX_WAV_BYTES);
  assert.deepEqual(baseline.document.sequences[0].captions, [...shortCaptions]);
  assert.deepEqual(baselineLayout.intervals.filter(interval => interval.kind === "caption"),
    shortCaptions.map(({ id, startFrame, durationFrames }) => ({ kind: "caption", captionId: id, startFrame,
      endFrame: startFrame + durationFrames })));
  assert.deepEqual(baselineLayout.intervals.filter(interval => interval.kind === "shot").map(({ sceneId, startFrame, endFrame }) =>
    [sceneId, startFrame, endFrame]), shortScenes.map(({ id, startFrame, endFrame }) => [id, startFrame, endFrame]));
  assert.deepEqual(shortScenes.map(scene => scene.startFrame), [0, ...shortScenes.slice(0, -1).map(scene => scene.endFrame)]);
  assert.equal(shortScenes.at(-1)!.endFrame, durationFrames);

  const baselineClock = verifyFrameClock(before.path), revisedClock = verifyFrameClock(after.path);
  assert.deepEqual(revisedClock, baselineClock);
  const pictures = await verifyPictures(before.path, after.path);
  assert.equal(pictures.baselineRgbHash, before.report.video.decoded.rgbHash);
  assert.equal(pictures.revisedRgbHash, after.report.video.decoded.rgbHash);
  assert.notEqual(pictures.baselineRgbHash, pictures.revisedRgbHash);
  const originalPcm = readPcm(before.path, before.report), revisedPcm = readPcm(after.path, after.report);
  assert.ok(originalPcm.equals(revisedPcm), "The visual revision changed decoded audio");
  const sampleRate = before.report.video.decoded.audio!.sampleRate;
  const audioWitnesses = await verifyShortAudio({ pcm: originalPcm, sampleRate, fps, stems: shortClips.map(({ role, clip }) =>
    ({ role, clip, bytes: retained.get(clip.assetId)! })) });

  // Both immutable approvals and their render jobs must still be readable after the edit, without rolling anything back.
  for (const [saved, deliverable] of [[baseline, before], [revised, after]] as const) {
    assert.deepEqual(await invoke<ProjectSnapshot>(editor, "project.snapshot.inspect", { snapshotId: saved.id }), saved);
    const job = await editor.jobs.get(deliverable.report.video.job.id);
    assert.deepEqual(job, deliverable.report.video.job);
    assert.equal(sha((await readVerifiedJobArtifact(artifacts, job!.result!))!), deliverable.artifactId.slice(7));
  }
  const exportEvidence = ({ file, artifactId, inputHash, report }: typeof before) => ({ file, artifactId, inputHash, report });
  Object.assign(evidence, { status: "passed", inputs, baseline: exportEvidence(before), revised: exportEvidence(after),
    timeline: baselineLayout, baselineClock, revisedClock, projectedLabelFrames, pictures, audioWitnesses,
    detail: { frame: detailFrame, changedPixels: detailChangedPixels,
      baseline: { file: beforeDetail.file, artifactId: beforeDetail.artifactId },
      revised: { file: afterDetail.file, artifactId: afterDetail.artifactId } },
    comparison: { audioSamplesIdentical: true, timelineIdentical: true, snapshotsAndVideosRetained: true,
      pcmHash: sha(originalPcm), revisedLabel: shortRevision.nodeId } });
  console.log("Verified complete spoken CPU cache short and snapshot label revision with identical decoded audio, timings and captions.");
  console.log("Verified both retained approvals and videos, intended frame-local change and independent background audibility.");
} catch (error) {
  Object.assign(evidence, { status: "failed", failure: error instanceof Error ? error.stack : String(error) });
  throw error;
} finally {
  try { await host?.close(); }
  finally {
    try { await save("evidence.json", evidence); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
