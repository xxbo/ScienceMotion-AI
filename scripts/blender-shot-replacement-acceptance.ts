import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PNG } from "pngjs";
import type { RenderJobRecord, RenderJobSubmission } from "../src/contracts/render-job";
import type { StandaloneShotSegmentReceipt } from "../src/contracts/retained-shot-segment";
import type { MultiEngineShotCutReport } from "../src/contracts/shot-cut";
import { hashProject, type ProjectSnapshot } from "../src/platform/project-snapshots";
import { validateJobRecord } from "../src/platform/render-job-validation";
import { RetainedShotCutStore } from "../src/platform/retained-shot-cut";
import { locateMultiEngineShotCutFrame } from "../src/platform/shot-cut";
import { prepareBlenderSharedShot } from "../src/renderers/blender/blender-shared-scene";
import { openRetainedCutStores, previewRgbHash, sha } from "./fixtures/retained-shot-cut";
import { threeCameraRange as range, threeStudyProjectId as projectId } from "./fixtures/three-camera-shot";
import { threeProfile as profile } from "./fixtures/three-scene-pixels";

const output = resolve("out/blender-shot-replacement"), frames = range.durationFrames, spanFrames = 14;
const spanStarts = [0, spanFrames, spanFrames * 2];
const frameBytes = profile.width * profile.height * 3;
const names = ["baseline", "replaced"] as const;
const seamFrames = [13, 14, 27, 28] as const;
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", profile, range };
const forbiddenSources = { read: async () => { throw new Error("Recovery must not read a source segment."); } };
type Cut = Awaited<ReturnType<RetainedShotCutStore["read"]>>;
type SourceEvidence = {
  renderer: RenderJobSubmission["renderer"];
  file: string; contentHash: string; sizeBytes: number; decodedRgbHash: string;
  clock: { frameCount: number; startPts: number; durationSeconds: number; timeBase: string };
};
type SharedShotEvidence = {
  schemaVersion: string; status: string; checkout: string; assurance: string; profile: typeof profile; range: typeof range;
  source: { projectId: string; snapshot: RenderJobSubmission["snapshot"]; snapshotBytesHash: string };
  inputHash: string;
  runtime: { inputHash: string; offline: boolean; headless: boolean; frameCount: number };
  blender: SourceEvidence;
  three: SourceEvidence & { job: RenderJobRecord };
};

const json = (file: string, value: unknown) => writeFile(join(output, file), JSON.stringify(value, null, 2) + "\n");

function decodeRgb(file: string) {
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe",
    "-threads", "1", "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-threads", "1", "-c:v",
    "rawvideo", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { timeout: 20_000, maxBuffer: frameBytes * frames + 1024 });
  assert.equal(rgb.length, frameBytes * frames);
  return rgb;
}
const pixelsAt = (rgb: Buffer, i: number) => rgb.subarray(i * frameBytes, (i + 1) * frameBytes);
const hashesOf = (rgb: Buffer) => Array.from({ length: frames }, (_, i) => sha(pixelsAt(rgb, i)));

function verifyClock(file: string) {
  const timeBase = "1/" + profile.fps * 1000;
  const checked = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_frames", "-show_entries",
    "stream=codec_type,codec_name,codec_tag_string,pix_fmt,width,height,avg_frame_rate,nb_frames,time_base,start_pts,duration_ts:frame=best_effort_timestamp",
    "-of", "json", file], { encoding: "utf8", timeout: 15_000 })) as {
      streams: Record<string, unknown>[]; frames: Array<{ best_effort_timestamp: number }>;
    };
  assert.deepEqual(checked.streams.map(s => [s.codec_type, s.codec_name, s.codec_tag_string, s.pix_fmt, s.width, s.height,
    s.avg_frame_rate, Number(s.nb_frames), s.time_base, s.start_pts, s.duration_ts]),
  [["video", "h264", "avc1", "yuv420p", profile.width, profile.height, "24/1", frames, timeBase, 0, frames * 1000]]);
  assert.deepEqual(checked.frames.map(f => f.best_effort_timestamp), Array.from({ length: frames }, (_, i) => i * 1000));
}

async function readSharedShot(reference: string, checkout: string) {
  const files = ["evidence.json", "snapshot.json", "shot-input.json", "three.mp4", "blender.mp4"] as const;
  const bytes = await Promise.all(files.map(name => readFile(join(reference, name))));
  const [reportBytes, snapshotBytes, inputBytes, threeBytes, blenderBytes] = bytes;
  const report = JSON.parse(reportBytes.toString("utf8")) as SharedShotEvidence;
  const snapshot = JSON.parse(snapshotBytes.toString("utf8")) as ProjectSnapshot;
  const binding = { id: snapshot.id, revisionId: snapshot.document.revisions.at(-1)!.id, contentHash: hashProject(snapshot.document) };
  assert.deepEqual([report.schemaVersion, report.checkout, report.status, report.profile, report.range, report.source.projectId,
    report.source.snapshot, report.source.snapshotBytesHash, snapshot.projectId, snapshot.contentHash],
  ["1.0.0", checkout, "passed", profile, range, projectId, binding, sha(snapshotBytes), projectId, binding.contentHash]);
  assert.ok(["delegated-cgroup-v2", "local-process-smoke"].includes(report.assurance));
  assert.deepEqual([report.inputHash, report.runtime.inputHash, report.runtime.offline, report.runtime.headless, report.runtime.frameCount],
    [sha(inputBytes), sha(inputBytes), true, true, frames]);
  const input = prepareBlenderSharedShot({
    project: snapshot.document, snapshotHash: binding.contentHash, revisionId: binding.revisionId, profile, ...range,
  });
  assert.deepEqual(inputBytes, Buffer.from(JSON.stringify(input)));
  for (const [name, data, media] of [["three.mp4", threeBytes, report.three], ["blender.mp4", blenderBytes, report.blender]] as const) {
    assert.deepEqual([media.file, media.contentHash, media.sizeBytes, media.clock.frameCount, media.clock.startPts, media.clock.durationSeconds],
      [name, sha(data), data.length, frames, 0, frames / profile.fps]);
  }
  const job = report.three.job;
  validateJobRecord(job);
  assert.deepEqual([job.state, job.outcomeUnknown, job.input.snapshot, job.input.projectId, job.input.profile, job.input.renderer, job.input.render],
    ["succeeded", false, binding, projectId, profile, { id: "three-js-project-graph", version: "1.1.0" }, { operation: "video", ...range }]);
  assert.deepEqual(job.input.renderer, report.three.renderer);
  assert.deepEqual(report.blender.renderer, { id: "blender-shared-shot", version: "1.0.0" });
  assert.deepEqual(job.result, { jobId: job.id, inputHash: job.inputHash, artifactId: "sha256:" + report.three.contentHash,
    contentHash: report.three.contentHash, sizeBytes: threeBytes.length, mediaType: "video/mp4",
    rendererId: report.three.renderer.id, rendererVersion: report.three.renderer.version });
  assert.notEqual(report.three.contentHash, report.blender.contentHash);
  return {
    report, snapshot, binding, threeBytes, blenderBytes, evidenceHash: sha(reportBytes),
    assertUnchanged: async () => {
      for (const [i, name] of files.entries()) assert.deepEqual(await readFile(join(reference, name)), bytes[i]);
    },
  };
}

function checkCut(cut: Cut, expected: string[], segmentIds: string[]) {
  const { plan, media, verification } = cut.report;
  const reportHash = sha(cut.reportBytes), videoHash = sha(cut.videoBytes);
  assert.deepEqual([cut.record.id, plan.schemaVersion, plan.profile, plan.durationFrames, media.frameCount, media.durationSeconds,
    media.timescale, media.contentHash, verification.mode, verification.allDecodedFramesMatch],
  ["sha256:" + reportHash, "1.2.0", profile, frames, frames, 1.75, 24000, videoHash, "lossless-reencode", true]);
  assert.deepEqual(plan.spans.map(span => span.segmentId), segmentIds);
  assert.deepEqual(plan.spans.map(span => [span.output, span.trim]),
    spanStarts.map(startFrame => {
      const placement = { startFrame, durationFrames: spanFrames };
      return [placement, placement];
    }));
  for (const span of plan.spans) assert.deepEqual(span.source.range, range);
  assert.deepEqual(verification.rgbFrameHashes, expected);
  const map = Array.from({ length: frames }, (_, i) => ({
    outputFrame: i, segmentId: segmentIds[Math.floor(i / spanFrames)], mediaFrame: i, sourceFrame: range.startFrame + i,
  }));
  for (const row of map) assert.deepEqual(locateMultiEngineShotCutFrame(plan, row.outputFrame), row);
  const witness = (i: number) => ({ ...map[i], rgbHash: expected[i] });
  assert.deepEqual(verification.seams, [
    { before: witness(13), after: witness(14) }, { before: witness(27), after: witness(28) },
  ]);
  return { id: cut.record.id, reportHash, videoHash, sourceMap: map, seams: verification.seams };
}

async function reopen(work: string, baselineId: string, replacementId: string) {
  const { artifacts, lifecycle } = openRetainedCutStores(work);
  const store = new RetainedShotCutStore(artifacts, lifecycle, forbiddenSources);
  for (const [i, id] of [baselineId, replacementId].entries()) {
    const opened = await store.read(id);
    assert.equal(opened.record.id, id);
    await Promise.all([
      writeFile(join(work, names[i] + ".mp4"), opened.videoBytes),
      writeFile(join(work, names[i] + ".json"), opened.reportBytes),
    ]);
  }
}

async function accept(reference: string) {
  await mkdir(output, { recursive: true });
  // Don't publish evidence from a previous successful run on a failed retry.
  const mediaFiles = [...names.flatMap(name => [name + ".mp4", name + ".json", ...seamFrames.map(i => name + "-" + i + ".png")]),
    "three-segment.json", "blender-segment.json"];
  for (const file of mediaFiles) await rm(join(output, file), { force: true });
  const work = await mkdtemp(join(tmpdir(), "sciencemotion-blender-replacement-"));
  try {
    const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
    evidence.checkout = checkout;
    const b = await readSharedShot(reference, checkout);
    evidence.source = { checkout, binding: b.binding, evidenceHash: b.evidenceHash, inputHash: b.report.inputHash };
    const { artifacts, refs, lifecycle, segments } = openRetainedCutStores(work);
    const receipt: StandaloneShotSegmentReceipt = {
      schemaVersion: "1.0.0", status: "passed", projectId, snapshot: b.binding,
      scope: { kind: "sequence", id: b.snapshot.document.sequences[0].id }, profile, range,
      renderer: b.report.blender.renderer, inputHash: b.report.inputHash, evidenceHash: b.evidenceHash,
      media: { contentHash: b.report.blender.contentHash, sizeBytes: b.blenderBytes.length, rgbHash: b.report.blender.decodedRgbHash },
    };
    await artifacts.put({ bytes: b.threeBytes, kind: "video", mediaType: "video/mp4" });
    const three = await segments.retain(b.snapshot, b.report.three.job);
    const blender = await segments.retainStandalone(b.snapshot, receipt, b.blenderBytes);
    assert.deepEqual(three.segment.source, blender.segment.source);
    assert.equal(three.decodedRgbHash, b.report.three.decodedRgbHash);
    assert.equal(blender.decodedRgbHash, b.report.blender.decodedRgbHash);
    assert.deepEqual(blender.segment.origin, { kind: "standalone", inputHash: b.report.inputHash, evidenceHash: b.evidenceHash });
    const threeId = three.record.id, blenderId = blender.record.id;
    assert.notEqual(threeId, blenderId);
    const [retainedThree, retainedBlender] = await Promise.all([segments.read(threeId), segments.read(blenderId)]);
    const threeInput = join(work, "input-three.mp4"), blenderInput = join(work, "input-blender.mp4");
    await writeFile(threeInput, retainedThree.videoBytes);
    await writeFile(blenderInput, retainedBlender.videoBytes);
    const originalRgb = decodeRgb(threeInput), replacementRgb = decodeRgb(blenderInput);
    assert.deepEqual([sha(originalRgb), sha(replacementRgb)], [b.report.three.decodedRgbHash, b.report.blender.decodedRgbHash]);
    const originalHashes = hashesOf(originalRgb), replacementHashes = hashesOf(replacementRgb);
    const expectedReplaced = originalHashes.map((hash, i) => i >= spanFrames && i < spanFrames * 2 ? replacementHashes[i] : hash);
    const diff = originalHashes.flatMap((hash, i) => hash === expectedReplaced[i] ? [] : [i]);
    assert.deepEqual(diff, Array.from({ length: spanFrames }, (_, i) => i + spanFrames), "Only the selected 14 frames should change");

    const store = new RetainedShotCutStore(artifacts, lifecycle, segments);
    const baseline = await store.retain(spanStarts.map(startFrame => ({
      segmentId: threeId, trim: { startFrame, durationFrames: spanFrames },
    })));
    const baseEvidence = checkCut(baseline, originalHashes, [threeId, threeId, threeId]);
    assert.equal(baseline.report.replacement, undefined);
    // The single scene and single sequence share this real B clip and clock. A scene-scoped
    // descriptor is valid on its own, but does not match the selected sequence binding.
    const mismatchedScope = await segments.retainStandalone(b.snapshot, {
      ...receipt, scope: { kind: "scene", id: b.snapshot.document.scenes[0].id },
    }, b.blenderBytes);
    const before = await refs.list({ ownerType: "shot-cut" });
    await assert.rejects(() => store.replaceShot(baseline.record.id, { spanIndex: 3, segmentId: blenderId }),
      { code: "SHOT_CUT_REPLACEMENT_INPUT" });
    await assert.rejects(() => store.replaceShot(baseline.record.id, { spanIndex: 1, segmentId: threeId }),
      { code: "SHOT_CUT_REPLACEMENT_INPUT" });
    await assert.rejects(() => store.replaceShot(baseline.record.id, { spanIndex: 1, segmentId: mismatchedScope.record.id }),
      { code: "SHOT_CUT_REPLACEMENT_SOURCE" });
    assert.deepEqual(await refs.list({ ownerType: "shot-cut" }), before, "Rejection must not publish a cut");
    const replaced = await store.replaceShot(baseline.record.id, { spanIndex: 1, segmentId: blenderId });
    const replacement = { baseCutId: baseline.record.id, spanIndex: 1, originalSegmentId: threeId, replacementSegmentId: blenderId };
    assert.deepEqual(replaced.report.replacement, replacement);
    assert.notEqual(replaced.record.id, baseline.record.id);
    const replEvidence = checkCut(replaced, expectedReplaced, [threeId, blenderId, threeId]);
    assert.deepEqual(replaced.report.plan.spans[0], baseline.report.plan.spans[0]);
    assert.deepEqual(replaced.report.plan.spans[2], baseline.report.plan.spans[2]);
    const { segmentId: _id, renderer: _renderer, mediaArtifactId: _media, ...placement } = replaced.report.plan.spans[1];
    const { segmentId: _oldId, renderer: _oldRenderer, mediaArtifactId: _oldMedia, ...originalPlacement } = baseline.report.plan.spans[1];
    assert.deepEqual(placement, originalPlacement);
    assert.deepEqual(await segments.read(threeId), retainedThree);
    assert.deepEqual(await segments.read(blenderId), retainedBlender);
    await b.assertUnchanged();

    for (const id of [threeId, blenderId, mismatchedScope.record.id]) await lifecycle.releaseOwner({ ownerType: "shot-segment", ownerId: id });
    const collection = await lifecycle.collectGarbage({ olderThanMs: 0, now: new Date(Date.now() + 1000) });
    assert.deepEqual(collection.errors, []);
    const collected = [threeId, blenderId, mismatchedScope.record.id, three.segment.media.artifactId,
      blender.segment.media.artifactId, three.segment.source.snapshot.artifactId];
    for (const id of collected) assert.ok(collection.deleted.includes(id), "Scratch sources no longer exist in the cut store");
    for (const info of [baseEvidence, replEvidence]) {
      assert.ok(!collection.deleted.includes(info.id) && !collection.deleted.includes("sha256:" + info.videoHash));
    }
    execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--reopen", work,
      baseline.record.id, replaced.record.id], { timeout: 20_000, maxBuffer: 32 * 1024 });
    const previews = [];
    const deliverables: Array<[string, Uint8Array]> = [
      ["three-segment.json", retainedThree.descriptorBytes], ["blender-segment.json", retainedBlender.descriptorBytes],
    ];
    for (const [i, cut] of [baseline, replaced].entries()) {
      const name = names[i], videoName = name + ".mp4", reportName = name + ".json";
      const videoPath = join(work, videoName), [video, report] = await Promise.all([readFile(videoPath), readFile(join(work, reportName))]);
      assert.deepEqual(video, Buffer.from(cut.videoBytes));
      assert.deepEqual(report, Buffer.from(cut.reportBytes));
      assert.deepEqual(JSON.parse(report.toString("utf8")) as MultiEngineShotCutReport, cut.report);
      verifyClock(videoPath);
      const rgb = decodeRgb(videoPath), expected = i === 0 ? originalHashes : expectedReplaced;
      assert.deepEqual(hashesOf(rgb), expected);
      deliverables.push([videoName, video], [reportName, report]);
      for (const frame of seamFrames) {
        const png = PNG.sync.write({ width: profile.width, height: profile.height, data: pixelsAt(rgb, frame) } as PNG,
          { inputColorType: 2, colorType: 2 });
        assert.equal(previewRgbHash(png), expected[frame]);
        const file = name + "-" + frame + ".png";
        deliverables.push([file, png]);
        previews.push({ cut: name, file, frame, sourceFrame: range.startFrame + frame, hash: sha(png), rgbHash: expected[frame] });
      }
    }
    await b.assertUnchanged();
    await Promise.all(deliverables.map(([file, bytes]) => writeFile(join(output, file), bytes)));
    evidence.inputs = { threeId, blenderId };
    evidence.baseline = baseEvidence;
    evidence.replaced = replEvidence;
    evidence.replacement = replacement;
    evidence.changedOutputFrames = diff;
    evidence.previews = previews;
    evidence.recovery = { reopenedInFreshProcess: true, cutReportAndMp4ByteIdentical: true, bothClocksVerified: true, collection };
    evidence.controls = { invalidSpan: "SHOT_CUT_REPLACEMENT_INPUT", sameSegment: "SHOT_CUT_REPLACEMENT_INPUT",
      mismatchedScope: "SHOT_CUT_REPLACEMENT_SOURCE", noRejectedCutPublished: true, sourceArtifactsUnchanged: true };
    evidence.status = "passed";
    console.log("Both 42-frame cuts (1.75 s at 24 fps) reopened byte-for-byte without sources. Only output [14, 28) uses Blender.");
    console.log("The other 28 frames match Three.js exactly. The source range and cut points are unchanged: 13 → 14 and 27 → 28.");
  } catch (error) {
    evidence.status = "failed";
    evidence.failure = error instanceof Error ? error.stack : String(error);
    throw error;
  } finally {
    try { await json("evidence.json", evidence); }
    finally { await rm(work, { recursive: true, force: true }); }
  }
}

if (process.argv[2] === "--reopen") await reopen(process.argv[3], process.argv[4], process.argv[5]);
else {
  const { values } = parseArgs({ options: { reference: { type: "string", default: "out/blender-shared-shot" } } });
  await accept(resolve(values.reference));
}
