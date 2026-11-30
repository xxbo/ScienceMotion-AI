import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import type { StandaloneShotSegmentReceipt } from "../src/contracts/retained-shot-segment";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import type { ProjectSnapshot } from "../src/platform/project-snapshots";
import { RetainedShotCutStore } from "../src/platform/retained-shot-cut";
import { locateMultiEngineShotCutFrame } from "../src/platform/shot-cut";
import { readPendulumAlignmentInputs } from "./fixtures/pendulum-alignment-inputs";
import { replayProfile as profile, replayRange as range, replaySceneId } from "./fixtures/pendulum-replay-project";
import { openRetainedCutStores, previewRgbHash, rehydrateRetainedCutInputs, sha } from "./fixtures/retained-shot-cut";

const output = resolve("out/three-engine-edit");
const mathEvidencePath = resolve("out/pendulum-math/evidence.json"), mathVideoPath = resolve("out/pendulum-math/pendulum-math.mp4");
const save = (file: string, value: unknown) => writeFile(join(output, file), JSON.stringify(value, null, 2) + "\n");
const frames = 107, frameSize = profile.width * profile.height * 3;
const trims = [
  { startFrame: 17, durationFrames: 40 },
  { startFrame: 29, durationFrames: 36 },
  { startFrame: 5, durationFrames: 31 },
] as const;
const starts = [0, 40, 76] as const;
const previewFiles = ["before-first-cut.png", "after-first-cut.png", "before-second-cut.png", "after-second-cut.png"];
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };
const forbiddenSources = { read: async () => { throw new Error("Reopening a retained cut must not read any input segment."); } };

function decodeRgb(path: string, count: number) {
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe",
    "-threads", "1", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough", "-c:v", "rawvideo",
    "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
    { timeout: 25_000, maxBuffer: frameSize * count + 1024 });
  assert.equal(rgb.length, frameSize * count);
  return rgb;
}

function frameHashes(rgb: Buffer) {
  return Array.from({ length: rgb.length / frameSize }, (_, i) => sha(rgb.subarray(i * frameSize, (i + 1) * frameSize)));
}

function checkClock(path: string, timescale: number) {
  const data = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_frames", "-show_entries",
    "stream=codec_type,codec_name,codec_tag_string,width,height,avg_frame_rate,nb_frames,time_base,start_pts,duration_ts:frame=best_effort_timestamp",
    "-of", "json", path], { encoding: "utf8", timeout: 15_000 })) as {
    streams: Record<string, unknown>[]; frames: { best_effort_timestamp: number }[];
  };
  assert.deepEqual(data.streams.map(s => [s.codec_type, s.codec_name, s.codec_tag_string, s.width, s.height,
    s.avg_frame_rate, Number(s.nb_frames), s.time_base, Number(s.start_pts), Number(s.duration_ts)]),
  [["video", "h264", "avc1", profile.width, profile.height, "25/1", frames, "1/" + timescale, 0, frames * (timescale / profile.fps)]]);
  assert.deepEqual(data.frames.map(f => f.best_effort_timestamp),
    Array.from({ length: frames }, (_, i) => i * (timescale / profile.fps)));
}

async function reopen(work: string, id: string) {
  const { artifacts, lifecycle } = openRetainedCutStores(work);
  const opened = await new RetainedShotCutStore(artifacts, lifecycle, forbiddenSources).read(id);
  await Promise.all([
    writeFile(join(work, "reopened.mp4"), opened.videoBytes),
    writeFile(join(work, "reopened.json"), opened.reportBytes),
  ]);
  console.log(JSON.stringify({ id: opened.record.id, reportHash: sha(opened.reportBytes), videoHash: sha(opened.videoBytes) }));
}

async function accept() {
  await mkdir(output, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), "sciencemotion-three-engine-edit-"));
  try {
    const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    evidence.checkout = checkout;
    const { inputs, assertOriginalsUnchanged } = await rehydrateRetainedCutInputs(work, checkout);
    const { artifacts, refs, lifecycle, segments } = openRetainedCutStores(work);
    const aligned = await readPendulumAlignmentInputs(checkout);
    assert.deepEqual(aligned.media.slice(0, 2).map(item => item.sha256), inputs.map(item => item.mediaHash));
    const manim = aligned.media.find(item => item.view === "manim");
    assert.ok(manim && "inputHash" in manim.receipt);
    const inputHash = manim.receipt.inputHash;
    assert.ok(typeof inputHash === "string");
    const mathEvidenceBytes = await readFile(mathEvidencePath);
    assert.equal(sha(mathEvidenceBytes), manim.receipt.sha256);
    const mathEvidence = JSON.parse(mathEvidenceBytes.toString("utf8")) as { media: { rgbHash: string } };
    const snapshot = JSON.parse(aligned.snapshotBytes.toString("utf8")) as ProjectSnapshot;
    const receipt: StandaloneShotSegmentReceipt = {
      schemaVersion: "1.0.0", status: "passed", projectId: snapshot.projectId, snapshot: aligned.binding,
      scope: { kind: "scene", id: replaySceneId }, profile, range, renderer: manim.renderer,
      inputHash, evidenceHash: manim.receipt.sha256,
      media: { contentHash: manim.sha256, sizeBytes: manim.bytes.length, rgbHash: mathEvidence.media.rgbHash },
    };

    const initialRefs = await refs.list({ ownerType: "shot-segment" });
    await assert.rejects(() => segments.retainStandalone({ ...snapshot, id: "wrong-source-snapshot" }, receipt, manim.bytes),
      { code: "SHOT_SEGMENT_SOURCE" });
    const changed = Buffer.from(manim.bytes);
    changed[0] ^= 1;
    await assert.rejects(() => segments.retainStandalone(snapshot, receipt, changed), { code: "SHOT_SEGMENT_INTEGRITY" });
    const wrongRgb = { ...receipt, media: { ...receipt.media, rgbHash: "0".repeat(64) } };
    await assert.rejects(() => segments.retainStandalone(snapshot, wrongRgb, manim.bytes), { code: "SHOT_SEGMENT_INTEGRITY" });
    assert.deepEqual(await refs.list({ ownerType: "shot-segment" }), initialRefs);
    const admitted = await segments.retainStandalone(snapshot, receipt, manim.bytes);
    assert.deepEqual([admitted.segment.schemaVersion, admitted.segment.source.scope, admitted.segment.origin, admitted.decodedRgbHash],
      ["1.1.0", receipt.scope, { kind: "standalone", inputHash: receipt.inputHash, evidenceHash: receipt.evidenceHash }, receipt.media.rgbHash]);

    const ids = [inputs[1].id, admitted.record.id, inputs[0].id], engines = ["three", "manim", "remotion"];
    const cutInputs = await Promise.all(ids.map(id => segments.read(id)));
    assert.deepEqual(cutInputs.map(({ segment }) => segment.source.range), [range, range, range]);
    assert.equal(new Set(ids).size, 3);
    const edit = ids.map((segmentId, i) => ({ segmentId, trim: trims[i] }));
    const expected: string[] = [];
    for (const [i, input] of cutInputs.entries()) {
      const path = join(work, "input-" + i + ".mp4");
      await writeFile(path, input.videoBytes);
      const raw = decodeRgb(path, range.durationFrames);
      const hashes = frameHashes(raw), trim = trims[i];
      if (i === 1) {
        assert.equal(sha(raw), receipt.media.rgbHash);
        assert.deepEqual(Buffer.from(input.videoBytes), manim.bytes);
      }
      expected.push(...hashes.slice(trim.startFrame, trim.startFrame + trim.durationFrames));
    }
    const cut = new RetainedShotCutStore(artifacts, lifecycle, segments);
    const cutRefsBefore = await refs.list({ ownerType: "shot-cut" });
    await assert.rejects(() => cut.retain([{ ...edit[0], trim: { startFrame: 80, durationFrames: 10 } }, edit[1], edit[2]]),
      { code: "SHOT_CUT_TRIM" });
    assert.deepEqual(await refs.list({ ownerType: "shot-cut" }), cutRefsBefore);
    await assert.rejects(() => cut.read("sha256:" + "0".repeat(64)), { code: "RETAINED_SHOT_CUT_MISSING" });
    const saved = await cut.retain(edit);
    const { record, report, reportBytes, videoBytes } = saved;
    const { plan, media, verification } = report;
    const reportHash = sha(reportBytes), videoHash = sha(videoBytes), mediaId = "sha256:" + videoHash;
    assert.deepEqual([record.id, plan.schemaVersion, plan.profile, plan.durationFrames, media.frameCount, media.durationSeconds,
      media.contentHash, verification.mode, verification.allDecodedFramesMatch],
    ["sha256:" + reportHash, "1.2.0", profile, frames, frames, 4.28, videoHash, "lossless-reencode", true]);
    assert.deepEqual(plan.spans.map(span => [span.segmentId, span.renderer, span.source, span.mediaArtifactId, span.trim, span.output]),
      cutInputs.map(({ segment }, i) => [ids[i], segment.renderer, segment.source, segment.media.artifactId, trims[i],
        { startFrame: starts[i], durationFrames: trims[i].durationFrames }]));
    assert.deepEqual(verification.rgbFrameHashes, expected);
    const expectedMap = Array.from({ length: frames }, (_, outputFrame) => {
      const i = outputFrame < 40 ? 0 : outputFrame < 76 ? 1 : 2;
      const mediaFrame = trims[i].startFrame + outputFrame - starts[i];
      return { outputFrame, segmentId: ids[i], mediaFrame, sourceFrame: range.startFrame + mediaFrame };
    });
    for (const row of expectedMap) assert.deepEqual(locateMultiEngineShotCutFrame(plan, row.outputFrame), row);
    const witness = (i: number) => ({ ...expectedMap[i], rgbHash: expected[i] });
    assert.deepEqual(verification.seams, [{ before: witness(39), after: witness(40) }, { before: witness(75), after: witness(76) }]);
    await assertOriginalsUnchanged();
    const manimOriginal = await segments.read(admitted.record.id);
    assert.equal(sha(manimOriginal.descriptorBytes), admitted.record.id.slice(7));
    assert.deepEqual(Buffer.from(manimOriginal.videoBytes), manim.bytes);

    const pins = await refs.list({ ownerType: "shot-cut", ownerId: record.id });
    assert.deepEqual(pins.map(ref => ref.artifactId).sort(), [record.id, mediaId].sort());
    for (const id of ids) await lifecycle.releaseOwner({ ownerType: "shot-segment", ownerId: id });
    const collection = await lifecycle.collectGarbage({ olderThanMs: 0, now: new Date(Date.now() + 1000) });
    assert.deepEqual(collection.errors, []);
    for (const source of cutInputs) {
      assert.ok(collection.deleted.includes(source.record.id));
      assert.ok(collection.deleted.includes(source.segment.media.artifactId));
      assert.ok(collection.deleted.includes(source.segment.source.snapshot.artifactId));
    }
    assert.ok(!collection.deleted.includes(record.id) && !collection.deleted.includes(mediaId));

    // Use a fresh process backed only by persisted report/media artifacts, with input reads forbidden.
    const child = execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--reopen", work, record.id],
      { encoding: "utf8", timeout: 20_000, maxBuffer: 32 * 1024 });
    assert.deepEqual(JSON.parse(child.trim()), { id: record.id, reportHash, videoHash });
    const reopenPath = join(work, "reopened.mp4"), recoveredMovie = await readFile(reopenPath);
    const recoveredReport = await readFile(join(work, "reopened.json"));
    assert.deepEqual(recoveredMovie, Buffer.from(videoBytes));
    assert.deepEqual(recoveredReport, Buffer.from(reportBytes));
    checkClock(reopenPath, media.timescale);
    const rgb = decodeRgb(reopenPath, frames);
    assert.deepEqual(frameHashes(rgb), expected);

    class CorruptCutReader extends FileSystemArtifactStore {
      override async read(id: string) {
        const bytes = await super.read(id);
        if (bytes && id === mediaId) bytes[0] ^= 1;
        return bytes;
      }
    }
    const corrupt = new RetainedShotCutStore(new CorruptCutReader(join(work, "artifacts")), lifecycle, forbiddenSources);
    await assert.rejects(() => corrupt.read(record.id), { code: "RETAINED_SHOT_CUT_INTEGRITY" });
    assert.deepEqual(await readFile(mathEvidencePath), mathEvidenceBytes);
    assert.deepEqual(await readFile(mathVideoPath), manim.bytes);
    const previews = [];
    for (const [i, frame] of [39, 40, 75, 76].entries()) {
      const pixels = rgb.subarray(frame * frameSize, (frame + 1) * frameSize);
      const png = PNG.sync.write({ width: profile.width, height: profile.height, data: pixels } as PNG,
        { inputColorType: 2, colorType: 2 });
      assert.equal(previewRgbHash(png), expected[frame]);
      const file = previewFiles[i];
      await writeFile(join(output, file), png);
      previews.push({ file, frame: witness(frame), contentHash: sha(png) });
    }
    await Promise.all([
      writeFile(join(output, "three-engine-edit.mp4"), recoveredMovie),
      writeFile(join(output, "edit.json"), recoveredReport),
      writeFile(join(output, "manim-segment.json"), manimOriginal.descriptorBytes),
    ]);
    evidence.inputs = cutInputs.map(({ segment }, i) => ({ id: ids[i], engine: engines[i], renderer: segment.renderer,
      mediaHash: segment.media.contentHash, source: segment.source, trim: trims[i] }));
    evidence.media = media;
    evidence.seams = verification.seams;
    evidence.previews = previews;
    evidence.recovery = { retainedId: record.id, reportHash, videoHash, reopenedInFreshProcess: true,
      originalReferencesReleased: true, collection, reportBytesMatch: true, videoBytesMatch: true, independentDecodedFrames: frames };
    evidence.controls = { staleManimSnapshot: "SHOT_SEGMENT_SOURCE", changedManimVideo: "SHOT_SEGMENT_INTEGRITY",
      changedManimRgbClaim: "SHOT_SEGMENT_INTEGRITY", invalidTrim: "SHOT_CUT_TRIM",
      missingCut: "RETAINED_SHOT_CUT_MISSING", corruptCutVideo: "RETAINED_SHOT_CUT_INTEGRITY",
      originalsUnchanged: true };
    evidence.status = "passed";
  } catch (error) {
    evidence.status = "failed";
    evidence.failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    try { await save("evidence.json", evidence); }
    finally { await rm(work, { recursive: true, force: true }); }
  }
  console.log("Verified 107 frames (4.28 s at 25 fps): Three.js -> Manim -> Remotion.");
  console.log("Cut 39 (Three.js source 63) -> 40 (Manim source 36); cut 75 (Manim source 71) -> 76 (Remotion source 12).");
  console.log("Reopened byte-identical report and MP4 after collecting the scratch sources. No source reads or rerender; independent decode matched all 107 frames.");
  console.log("Stale Manim snapshot, altered Manim bytes, wrong Manim RGB claim, invalid trim, missing cut and corrupted cut rejected. Archived originals unchanged.");
  console.log("Evidence: three-engine-edit.mp4, edit.json, manim-segment.json, four cut PNGs and evidence.json.");
}

if (process.argv[2] === "--reopen") await reopen(process.argv[3], process.argv[4]);
else await accept();
