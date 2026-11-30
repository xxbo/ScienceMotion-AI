import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ShotCutReport } from "../src/contracts/shot-cut";
import { assembleShotCutEdit, locateShotCutEditFrame } from "../src/platform/shot-cut";
import { replayProfile as profile, replayRange as range } from "./fixtures/pendulum-replay-project";
import { previewRgbHash, rehydrateRetainedCutInputs, sha } from "./fixtures/retained-shot-cut";

const baseline = resolve("out/two-engine-cut"), output = resolve("out/two-engine-edit");
const save = (file: string, value: unknown) => writeFile(join(output, file), JSON.stringify(value, null, 2) + "\n");
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };
const baselineFiles = ["evidence.json", "cut.json", "two-engine-cut.mp4"];
const frames = 71, seam = 40;
const ffmpegBase = ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe", "-threads", "1"];

function decodedFrameHashes(file: string) {
  const stride = profile.width * profile.height * 3;
  const rgb = execFileSync("ffmpeg", [...ffmpegBase, "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough",
    "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
    { timeout: 15_000, maxBuffer: stride * frames + 1024 });
  assert.equal(rgb.byteLength, stride * frames);
  return Array.from({ length: frames }, (_, i) => sha(rgb.subarray(i * stride, (i + 1) * stride)));
}

await mkdir(output, { recursive: true });
const work = await mkdtemp(join(tmpdir(), "sciencemotion-two-engine-edit-"));
try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  evidence.checkout = checkout;
  const { inputs, reader, assertOriginalsUnchanged } = await rehydrateRetainedCutInputs(work, checkout);
  const [bEvidenceBytes, bReportBytes, bVideoBytes] = await Promise.all(baselineFiles.map(file => readFile(join(baseline, file))));
  const bEvidence = JSON.parse(bEvidenceBytes.toString("utf8")) as {
    checkout: string; status: string; inputs: typeof inputs; media: ShotCutReport["media"];
  };
  const b = JSON.parse(bReportBytes.toString("utf8")) as ShotCutReport;
  assert.deepEqual([bEvidence.checkout, bEvidence.status, bEvidence.inputs, bEvidence.media],
    [checkout, "passed", inputs, b.media]);
  assert.equal(b.media.contentHash, sha(bVideoBytes));
  assert.deepEqual([b.plan.schemaVersion, b.plan.profile, b.plan.durationFrames, b.verification.mode,
    b.verification.allDecodedFramesMatch, b.verification.rgbFrameHashes.length],
    ["1.0.0", profile, 178, "stream-copy", true, 178]);
  assert.deepEqual(b.plan.spans.map(span => span.segmentId), inputs.map(row => row.id));
  assert.deepEqual(b.plan.spans.map(span => span.output),
    [{ startFrame: 0, durationFrames: 89 }, { startFrame: 89, durationFrames: 89 }]);

  // Reverse B's engine order and remove both head and tail frames from each retained segment.
  const edit = [
    { segmentId: inputs[1].id, trim: { startFrame: 17, durationFrames: 40 } },
    { segmentId: inputs[0].id, trim: { startFrame: 5, durationFrames: 31 } },
  ];
  evidence.edit = edit;
  const { bytes, report } = await assembleShotCutEdit(reader, edit);
  const { plan, media, verification } = report, { before, after } = verification.seam;
  assert.deepEqual([plan.schemaVersion, plan.profile, plan.durationFrames, media.frameCount, media.durationSeconds, media.contentHash,
    media.codec, media.sampleEntry, media.pixelFormat, media.silent, verification.mode, verification.allDecodedFramesMatch],
    ["1.1.0", profile, frames, frames, 2.84, sha(bytes), "h264", "avc1", "yuv420p", true, "lossless-reencode", true]);
  assert.deepEqual(plan.spans.map(({ trim, output, ...origin }) => origin),
    [b.plan.spans[1], b.plan.spans[0]].map(({ output, ...origin }) => origin));
  assert.deepEqual(plan.spans.map(span => span.trim), edit.map(entry => entry.trim));
  assert.deepEqual(plan.spans.map(span => span.output),
    [{ startFrame: 0, durationFrames: 40 }, { startFrame: 40, durationFrames: 31 }]);
  const expectedHashes = [
    ...b.verification.rgbFrameHashes.slice(89 + 17, 89 + 57),
    ...b.verification.rgbFrameHashes.slice(5, 36),
  ];
  assert.deepEqual(verification.rgbFrameHashes, expectedHashes);
  const expectedMap = Array.from({ length: frames }, (_, outputFrame) => {
    const first = outputFrame < seam, mediaFrame = first ? 17 + outputFrame : 5 + outputFrame - seam;
    return { outputFrame, segmentId: edit[first ? 0 : 1].segmentId, mediaFrame, sourceFrame: range.startFrame + mediaFrame };
  });
  for (const expected of expectedMap) assert.deepEqual(locateShotCutEditFrame(plan, expected.outputFrame), expected);
  assert.deepEqual([before, after], [seam - 1, seam].map(i => ({ ...expectedMap[i], rgbHash: expectedHashes[i] })));
  assert.notEqual(before.rgbHash, after.rgbHash);
  for (const outOfRange of [-1, frames]) assert.throws(() => locateShotCutEditFrame(plan, outOfRange));

  const invalidTrims = {
    negativeStart: { startFrame: -1, durationFrames: 1 },
    fractionalStart: { startFrame: 0.5, durationFrames: 1 },
    empty: { startFrame: 0, durationFrames: 0 },
    pastEnd: { startFrame: 88, durationFrames: 2 },
  };
  const rejectedTrims: Record<string, string> = {};
  for (const [name, trim] of Object.entries(invalidTrims)) {
    await assert.rejects(() => assembleShotCutEdit(reader, [{ segmentId: edit[0].segmentId, trim }, edit[1]]),
      { code: "SHOT_CUT_TRIM" });
    rejectedTrims[name] = "SHOT_CUT_TRIM";
  }
  await assertOriginalsUnchanged();
  for (const [i, file] of baselineFiles.entries())
    assert.deepEqual(await readFile(join(baseline, file)), [bEvidenceBytes, bReportBytes, bVideoBytes][i]);

  const path = join(work, "edit.mp4");
  await writeFile(path, bytes);
  assert.deepEqual(decodedFrameHashes(path), expectedHashes);
  execFileSync("ffmpeg", [...ffmpegBase, "-i", path, "-map", "0:v:0", "-vf", "select=eq(n\\,39)+eq(n\\,40)",
    "-frames:v", "2", "-fps_mode", "passthrough", "-c:v", "png", "-threads", "1", "-pix_fmt", "rgb24",
    "-start_number", "0", join(work, "seam-%d.png")], { timeout: 15_000 });
  const previews = [];
  for (const [index, frame] of [before, after].entries()) {
    const png = await readFile(join(work, "seam-" + index + ".png")), file = index === 0 ? "before-cut.png" : "after-cut.png";
    assert.equal(previewRgbHash(png), frame.rgbHash);
    await writeFile(join(output, file), png);
    previews.push({ file, frame, contentHash: sha(png) });
  }
  await Promise.all([writeFile(join(output, "two-engine-edit.mp4"), bytes), save("edit.json", report)]);
  evidence.inputs = [inputs[1], inputs[0]];
  evidence.reference = { checkout, reportHash: sha(bReportBytes), mediaHash: b.media.contentHash, evidenceHash: sha(bEvidenceBytes) };
  evidence.media = media;
  evidence.seam = verification.seam;
  evidence.previews = previews;
  evidence.controls = { rejectedTrims, authenticatedFrameMap: frames, independentDecodeMatched: true,
    retainedOriginalsUnchanged: true, baselineUnchanged: true };
  evidence.status = "passed";
} catch (error) {
  evidence.status = "failed";
  evidence.failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  try { await save("evidence.json", evidence); }
  finally { await rm(work, { recursive: true, force: true }); }
}

console.log("Independently decoded and verified 71 trimmed and reordered frames (2.84 s at 25 fps).");
console.log("Cut at output frame 39 (Three.js source frame 63) -> 40 (Remotion source frame 12).");
console.log("Original A descriptors, MP4s and snapshot and the B delivery were unchanged.");
console.log("Evidence files in out/two-engine-edit: two-engine-edit.mp4, edit.json, before-cut.png, after-cut.png, evidence.json.");
