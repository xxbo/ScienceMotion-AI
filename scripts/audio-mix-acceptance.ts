import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CreativeAssetImport, CreativeHost, CreativeSession, SnapshotReceipt } from "../src/contracts/creative-host";
import type { ProjectDocument } from "../src/contracts/project";
import type { TimelinePatchOperation } from "../src/contracts/project-patch";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { openCreativeHost } from "../src/platform/creative-host";
import type { ProjectSnapshot } from "../src/platform/project-snapshots";

const output = resolve("out/audio-mix");
const files = ["evidence.json", "narration-only.mp4", "mixed-foreground.mp4", "mixed-job.mp4",
  "mixed-cropped.mp4", "background-only.mp4", "narration.wav", "background.wav"];
await mkdir(output, { recursive: true });
for (const name of files) await rm(join(output, name), { force: true });
const temporary = await mkdtemp(join(tmpdir(), "sciencemotion-audio-mix-")), directory = join(temporary, "host");
const artifacts = new FileSystemArtifactStore(join(directory, "artifacts"));
const fps = 24, sampleRate = 48_000, width = 320, height = 180, durationFrames = 84;
const bedHz = 330, voiceHz = 910, bedGain = 0.4, voiceGain = 0.7, bedAmplitude = 7000, voiceAmplitude = 9500;
const audiblePolicy = { duckMultiplier: 0.25, attackMs: 50, releaseMs: 150 };
const legacyMonoNarrationLevel = voiceAmplitude * voiceGain * Math.SQRT1_2 / 32_768;
const bed = { id: "bed-clip", assetId: "bed", startFrame: 5, durationFrames: 73, inFrame: 8, gain: bedGain };
const voice = { id: "voice-clip", assetId: "voice", startFrame: 25, durationFrames: 29, inFrame: 4, gain: voiceGain };
const subtitle = { startFrame: 30, durationFrames: 21, text: "Narration caption" };
const projectId = "audio-mix-acceptance", runId = "p2-6-b-audio-mix";
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running",
  profile: { width, height, fps, durationFrames }, audiblePolicy,
  fixture: "Approved synthetic PCM timing tones, not narration speech or licensed music." };
let host: CreativeHost | undefined, calls = 0;

const actor = () => host!.createSession({ projectId,
  permissions: ["project.read", "project.write", "snapshot.read", "snapshot.write", "artifact.write"],
  toolIds: ["project.create", "project.inspect", "project.scene.create", "graphics.2d.shape.create",
    "assets.import", "timeline.edit", "project.snapshot.save", "project.snapshot.inspect", "render.video"] });
async function invoke<T>(session: CreativeSession, toolId: string, input: unknown) {
  const result = await session.invoke({ runId, callId: String(++calls), toolVersion: "1.0.0", toolId, input });
  assert.ok(result.ok, `${toolId}: ${JSON.stringify(result.diagnostics)}`);
  return result.output as T;
}
const edit = (session: CreativeSession, baseRevisionId: string, edits: TimelinePatchOperation[]) =>
  invoke<{ revisionId: string; changedClipIds: string[] }>(session, "timeline.edit", { baseRevisionId, edits });
const inspect = (session: CreativeSession, snapshotId: string) =>
  invoke<ProjectSnapshot>(session, "project.snapshot.inspect", { snapshotId });
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function wav(frames: number, hz: number, amplitude: number) {
  const count = sampleRate * frames / fps, bytes = Buffer.alloc(44 + count * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * hz * i / sampleRate)), 44 + i * 2);
  return bytes;
}

type Range = { startFrame: number; durationFrames: number };
type Probe = { frame: number; bed: number; voice: number; rms: number };
const full: Range = { startFrame: 0, durationFrames };
const crop: Range = { startFrame: 32, durationFrames: 40 };
const bedOnly: Range = { startFrame: 9, durationFrames: 14 };
const hasCaption = (frame: number) => subtitle.startFrame <= frame && frame < subtitle.startFrame + subtitle.durationFrames;
const probeFrames = [2, 13, 19, 35, 44, 63, 70, 81];
const ff = (args: string[], maxBuffer = 1024 * 1024) => execFileSync("ffmpeg",
  ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe", "-threads", "1", ...args], { maxBuffer, timeout: 20_000 });

/** Measure modes away from cadence boundaries. Edge-level audio timing belongs to P2.6-C. */
function probe(pcm: Buffer, channels: number, range: Range, frame: number): Probe {
  const count = 4_800, offset = Math.round((frame - range.startFrame + 0.5) * sampleRate / fps - count / 2);
  const stride = channels * 2;
  assert.ok(offset >= 0 && (offset + count) * stride <= pcm.length, "Tone probe exceeds delivered audio");
  const angular = [bedHz, voiceHz].map(hz => 2 * Math.PI * hz / sampleRate);
  const cos = [0, 0], sin = [0, 0];
  let squares = 0;
  for (let i = 0; i < count; i++) {
    // Observe the first channel directly so stereo/mono downmix gain can't skew measurements.
    const sample = pcm.readInt16LE((offset + i) * stride) / 32_768;
    squares += sample * sample;
    angular.forEach((w, k) => {
      cos[k] += sample * Math.cos(w * i);
      sin[k] += sample * Math.sin(w * i);
    });
  }
  const [bed, voice] = cos.map((real, i) => 2 * Math.hypot(real, sin[i]) / count);
  return { frame, bed, voice, rms: Math.sqrt(squares / count) };
}

async function decoded(artifactId: string, filename: string, range: Range, samples: number[], mode: "narration" | "mixed") {
  const path = join(output, filename), bytes = await artifacts.read(artifactId);
  assert.ok(bytes);
  assert.equal(artifactId, "sha256:" + sha(bytes));
  await writeFile(path, bytes);
  const { streams } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe",
    "-show_entries", "stream=codec_type,codec_name,width,height,avg_frame_rate,start_time,duration,sample_rate,channels",
    "-of", "json", path], { encoding: "utf8", timeout: 15_000 })) as { streams: Array<Record<string, unknown>> };
  const video = streams.find(stream => stream.codec_type === "video"), audio = streams.find(stream => stream.codec_type === "audio");
  const seconds = range.durationFrames / fps, channels = Number(audio?.channels);
  assert.equal(streams.length, 2, "Expected one video and one mixed AAC track");
  assert.deepEqual([video?.codec_name, video?.width, video?.height, video?.avg_frame_rate],
    ["h264", width, height, `${fps}/1`]);
  approx(Number(video?.duration), seconds, 0.000001, `${filename}: video duration`);
  assert.deepEqual([audio?.codec_name, Number(audio?.sample_rate), Number(audio?.start_time)], ["aac", sampleRate, 0]);
  assert.ok(mode === "narration" ? [1, 2].includes(channels) : channels === 2,
    `${filename}: unexpected channel layout`);
  assert.ok(Math.abs(Number(audio?.duration) - seconds) <= 1024 / sampleRate);
  const stride = width * height * 3, size = stride * range.durationFrames;
  const rgb = ff(["-i", path, "-map", "0:v:0", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], size + 1024);
  assert.equal(rgb.length, size);
  const captionInk = Array.from({ length: range.durationFrames }, (_, i) => {
    let count = 0;
    for (let pixel = i * stride + 85 * width * 3; pixel < (i + 1) * stride; pixel += 3)
      if (rgb[pixel] >= 210 && rgb[pixel + 1] >= 210 && rgb[pixel + 2] >= 210) count++;
    const frame = range.startFrame + i;
    assert.ok(hasCaption(frame) ? count > 30 : count === 0, `${filename}: caption ink at source frame ${frame} = ${count}`);
    return count;
  });
  const pcm = ff(["-i", path, "-map", "0:a:0", "-ar", String(sampleRate), "-f", "s16le", "pipe:1"]);
  const expectedSamples = Math.round(seconds * sampleRate);
  const pcmSamples = pcm.length / (2 * channels);
  assert.ok(Number.isInteger(pcmSamples) && Math.abs(pcmSamples - expectedSamples) <= 1024);
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)) / 32_768);
  assert.ok(peak < 0.95, `${filename}: unexpected clipping with the low-level input fixture`);
  return { artifactId, filename, range, streams, channels, rgbHash: sha(rgb), pcmHash: sha(pcm), pcmSamples, peak, captionInk,
    probes: samples.map(frame => probe(pcm, channels, range, frame)) };
}
const render = async (session: CreativeSession, snapshotId: string, filename: string, range: Range, samples: number[],
  mode: "narration" | "mixed" = "mixed") => {
  const { artifactId } = await invoke<{ artifactId: string }>(session, "render.video", { snapshotId, ...range });
  return decoded(artifactId, filename, range, samples, mode);
};
function approx(value: number, expected: number, tolerance: number, label: string) {
  assert.ok(Math.abs(value - expected) <= tolerance, `${label}: measured ${value}, expected ${expected} ± ${tolerance}`);
}
const at = (samples: Probe[], frame: number) => samples.find(sample => sample.frame === frame)!;

try {
  evidence.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5_000 }).trim();
  evidence.worktreeDirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8", timeout: 5_000 }).trim() !== "";
  const wavs = [wav(40, voiceHz, voiceAmplitude), wav(88, bedHz, bedAmplitude)] as const;
  const approvals: CreativeAssetImport[] = [
    { projectId, sourceId: "voice-source", path: join(temporary, "voice.wav"), mediaType: "audio/wav" },
    { projectId, sourceId: "bed-source", path: join(temporary, "bed.wav"), mediaType: "audio/wav" },
  ];
  await Promise.all(approvals.map(({ path }, i) => writeFile(path, wavs[i])));
  host = await openCreativeHost({ directory, assetImports: approvals });
  const editor = actor();
  await invoke(editor, "project.create", { name: "Narration with ducked background", episodeId: runId, width, height, fps, durationFrames });
  await invoke(editor, "project.scene.create", { sceneId: "scene", name: "Audio fixture", durationFrames });
  await invoke(editor, "graphics.2d.shape.create", { sceneId: "scene", nodeId: "canvas", primitive: "rect", x: 0, y: 0, width, height, fill: "#175970" });
  const importWav = (sourceId: string, assetId: string) => invoke<{ artifactId: string; revisionId: string }>(
    editor, "assets.import", { sourceId, assetId, mediaType: "audio/wav" });
  const importedVoice = await importWav(approvals[0].sourceId, voice.assetId);
  const placedVoice = await edit(editor, importedVoice.revisionId, [
    { op: "place-clip", trackId: "voice-track", clip: voice }, { op: "set-caption", captionId: "voice-caption", caption: subtitle },
  ]);
  const baseline = await invoke<SnapshotReceipt>(editor, "project.snapshot.save", { snapshotId: "narration-only", revisionId: placedVoice.revisionId });
  const importedBed = await importWav(approvals[1].sourceId, bed.assetId);
  const placedBed = await edit(editor, importedBed.revisionId, [{ op: "place-clip", trackId: "bed-track", audioRole: "background", clip: bed }]);
  assert.deepEqual(placedBed.changedClipIds, [bed.id]);
  const mixed = await invoke<SnapshotReceipt>(editor, "project.snapshot.save", { snapshotId: "mix", revisionId: placedBed.revisionId });
  assert.notEqual(mixed.contentHash, baseline.contentHash);
  const [before, withBed] = await Promise.all([inspect(editor, baseline.id), inspect(editor, mixed.id)]);
  const original = before.document, authored = withBed.document;
  assert.deepEqual(authored.sequences[0].captions, original.sequences[0].captions);
  assert.deepEqual(authored.shots, original.shots);
  assert.deepEqual(authored.clips?.find(clip => clip.id === voice.id), voice);
  assert.deepEqual(authored.clips?.find(clip => clip.id === bed.id), bed);
  const narrationOnly = await render(editor, baseline.id, "narration-only.mp4", full, probeFrames, "narration");
  evidence.narrationOnly = narrationOnly;
  const foreground = await render(editor, mixed.id, "mixed-foreground.mp4", full, probeFrames);
  evidence.foreground = foreground;
  const cropped = await render(editor, mixed.id, "mixed-cropped.mp4", crop, [35, 44, 63, 70]);
  evidence.cropped = cropped;
  const backgroundOnly = await render(editor, mixed.id, "background-only.mp4", bedOnly, [13, 19]);
  evidence.backgroundOnly = backgroundOnly;
  assert.equal(foreground.rgbHash, narrationOnly.rgbHash, "Background audio must not change rendered pixels");
  assert.deepEqual(foreground.captionInk, narrationOnly.captionInk);
  assert.notEqual(foreground.pcmHash, narrationOnly.pcmHash, "The mix must not silently drop the background track");
  for (const f of [2, 81]) assert.ok(at(foreground.probes, f).rms < 0.003, "Audio should be silent outside both placements");
  const ratios = [];
  for (const f of [13, 19, 63, 70]) {
    const sample = at(foreground.probes, f);
    approx(sample.bed, bedAmplitude * bedGain / 32_768, 0.012, `Background level at frame ${f}`);
    assert.ok(sample.voice < 0.008 && at(narrationOnly.probes, f).rms < 0.003);
  }
  const fullBed = (at(foreground.probes, 13).bed + at(foreground.probes, 19).bed) / 2;
  for (const f of [35, 44]) {
    const sample = at(foreground.probes, f), ref = at(narrationOnly.probes, f), ratio = sample.bed / fullBed;
    // Preserve the legacy per-channel level (project mono narration is sent to stereo at -3 dB per channel).
    const refAsStereo = ref.voice * (narrationOnly.channels === 1 ? Math.SQRT1_2 : 1);
    assert.ok(sample.bed > 0.012, "The background stays audible while ducked");
    approx(ratio, audiblePolicy.duckMultiplier, 0.06, `Ducked background ratio at frame ${f}`);
    assert.ok(ref.voice > 0.13 && ref.bed < 0.008, `Unexpected narration-only signal at frame ${f}: ${JSON.stringify(ref)}`);
    approx(refAsStereo, legacyMonoNarrationLevel, 0.012, `Expected legacy narration level at frame ${f}`);
    approx(sample.voice / refAsStereo, 1, 0.085, `Narration level relative to the unmixed export at frame ${f}`);
    ratios.push({ frame: f, backgroundRatio: ratio, narrationRatio: sample.voice / refAsStereo });
  }
  for (const sample of [...cropped.probes, ...backgroundOnly.probes]) {
    const ref = at(foreground.probes, sample.frame);
    approx(sample.bed, ref.bed, 0.009, `Bed level in a cropped export at frame ${sample.frame}`);
    approx(sample.voice, ref.voice, 0.012, `Narration level in a cropped export at frame ${sample.frame}`);
  }

  await host.close();
  await Promise.all(approvals.map(({ path }) => rm(path)));
  for (const { path } of approvals) await assert.rejects(() => readFile(path), { code: "ENOENT" });
  host = await openCreativeHost({ directory, renderWorker: {} });
  const reopened = actor();
  assert.deepEqual(await inspect(reopened, mixed.id), withBed);
  assert.deepEqual((await invoke<ProjectDocument>(reopened, "project.inspect", {})).clips, authored.clips);
  const { record: admitted } = await reopened.jobs.submit({ toolId: "render.video", input: { snapshotId: mixed.id, ...full },
    toolVersion: "1.0.0", runId, callId: "mixed-reopen", submissionId: "mixed-reopen" });
  let job = admitted;
  const deadline = Date.now() + 85_000;
  while (["queued", "running", "stopping", "publishing"].includes(job.state)) {
    assert.ok(Date.now() < deadline, "Reopened mixed render job did not settle");
    await new Promise(resolve => setTimeout(resolve, 50));
    const current = await reopened.jobs.get(admitted.id);
    assert.ok(current);
    job = current;
  }
  assert.equal(job.state, "succeeded", JSON.stringify(job.diagnostic));
  assert.equal(job.outcomeUnknown, false);
  assert.deepEqual(job.input.snapshot, { id: mixed.id, contentHash: mixed.contentHash, revisionId: placedBed.revisionId });
  assert.ok(job.result);
  const backgroundJob = await decoded(job.result.artifactId, "mixed-job.mp4", full, probeFrames, "mixed");
  assert.deepEqual([backgroundJob.rgbHash, backgroundJob.pcmHash], [foreground.rgbHash, foreground.pcmHash]);
  const inputs = [];
  for (const [i, imported] of [importedVoice, importedBed].entries()) {
    const bytes = await artifacts.read(imported.artifactId);
    assert.ok(bytes);
    assert.deepEqual(Buffer.from(bytes), wavs[i]);
    assert.equal(imported.artifactId, "sha256:" + sha(bytes));
    const file = i === 0 ? "narration.wav" : "background.wav";
    await writeFile(join(output, file), bytes);
    inputs.push({ file, artifactId: imported.artifactId, sha256: sha(bytes), bytes: bytes.length });
  }
  Object.assign(evidence, { status: "passed", inputs, snapshot: { baseline, mixed },
    reopenedJob: { ...backgroundJob, job }, ratios, originalSourcesRemoved: true, decodedForegroundAndWorkerMatch: true,
    visualAndCaptionPixelsUnchanged: true, legacyMonoNarrationLevel, narrationAndBackgroundGain: { narration: voiceGain, background: bedGain } });
  console.log("Verified decoded AAC background gain, 0.25 ducking during narration, recovered level, and a preserved narration level.");
  console.log("Verified cropped and background-only exports, unchanged subtitle pixels, and matching decoded foreground and reopened job media.");
} catch (error) {
  Object.assign(evidence, { status: "failed", failure: error instanceof Error ? error.stack : String(error) });
  throw error;
} finally {
  try { await host?.close(); }
  finally {
    try { await writeFile(join(output, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n"); }
    finally { await rm(temporary, { recursive: true, force: true }); }
  }
}
