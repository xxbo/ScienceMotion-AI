import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assembleShotCut, assertShotCutFrames, locateShotCutFrame } from "../src/platform/shot-cut";
import { replayProfile as profile } from "./fixtures/pendulum-replay-project";
import { previewRgbHash, rehydrateRetainedCutInputs, sha } from "./fixtures/retained-shot-cut";

const output = resolve("out/two-engine-cut");
const save = (file: string, value: unknown) => writeFile(join(output, file), JSON.stringify(value, null, 2) + "\n");
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };

await mkdir(output, { recursive: true });
const work = await mkdtemp(join(tmpdir(), "sciencemotion-two-engine-cut-"));
try {
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  evidence.checkout = checkout;
  const { inputs, reader } = await rehydrateRetainedCutInputs(work, checkout);
  const ids = inputs.map(row => row.id);
  const { bytes, report } = await assembleShotCut(reader, ids);
  const { plan, verification } = report, { before, after } = verification.seam;
  assert.deepEqual(plan.spans.map(span => span.segmentId), ids);
  assert.deepEqual(plan.spans.map(span => span.output), [{ startFrame: 0, durationFrames: 89 }, { startFrame: 89, durationFrames: 89 }]);
  assert.deepEqual([plan.profile, plan.durationFrames, report.media.frameCount, report.media.durationSeconds], [profile, 178, 178, 7.12]);
  assert.deepEqual([before.outputFrame, before.sourceFrame, after.outputFrame, after.sourceFrame], [88, 95, 89, 7]);
  assert.equal(locateShotCutFrame(plan, 0).sourceFrame, 7);
  assert.equal(locateShotCutFrame(plan, 177).sourceFrame, 95);
  assert.notEqual(before.rgbHash, after.rgbHash);
  assert.equal(report.media.contentHash, sha(bytes));
  const duplicated = [...verification.rgbFrameHashes];
  duplicated[after.outputFrame] = before.rgbHash;
  assert.throws(() => assertShotCutFrames(plan, [verification.rgbFrameHashes.slice(0, 89), verification.rgbFrameHashes.slice(89)], duplicated),
    /output frame 89/);
  for (const origin of inputs) assert.equal(sha((await reader.read(origin.id)).videoBytes), origin.mediaHash);

  const path = join(work, "cut.mp4");
  await writeFile(path, bytes);
  execFileSync("ffmpeg", ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe", "-threads", "1",
    "-i", path, "-map", "0:v:0", "-vf", "select=eq(n\\,88)+eq(n\\,89)", "-frames:v", "2", "-fps_mode", "passthrough",
    "-c:v", "png", "-threads", "1", "-pix_fmt", "rgb24", "-start_number", "0", join(work, "seam-%d.png")], { timeout: 15_000 });
  const previews = [];
  for (const [index, frame] of [before, after].entries()) {
    const png = await readFile(join(work, "seam-" + index + ".png")), file = index === 0 ? "before-cut.png" : "after-cut.png";
    assert.equal(previewRgbHash(png), frame.rgbHash);
    await writeFile(join(output, file), png);
    previews.push({ file, frame, contentHash: sha(png) });
  }
  await Promise.all([writeFile(join(output, "two-engine-cut.mp4"), bytes), save("cut.json", report)]);
  evidence.inputs = inputs;
  evidence.media = report.media;
  evidence.seam = verification.seam;
  evidence.previews = previews;
  evidence.controls = { duplicatedSeamFrameRejected: after.outputFrame, inputBytesUnchanged: true };
  evidence.status = "passed";
  console.log("Verified the 178-frame stream-copy cut. Frame 88 is Remotion source frame 95. Frame 89 is Three.js source frame 7.");
} catch (error) {
  evidence.status = "failed";
  evidence.failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  try { await save("evidence.json", evidence); }
  finally { await rm(work, { recursive: true, force: true }); }
}
