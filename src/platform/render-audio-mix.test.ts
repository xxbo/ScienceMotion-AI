import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { Clip } from "../contracts/project";
import type { ProjectGraphVideoRequest } from "../contracts/renderer";
import { createEmptyProject } from "./empty-project";
import { AUDIO_MIX_SAMPLE_RATE, BACKGROUND_DUCK_ATTACK_MS, BACKGROUND_DUCK_GAIN, BACKGROUND_DUCK_RELEASE_MS,
  mixRenderAudio } from "./render-audio-mix";
import { readPcmWav } from "./wav-input";
import { verifiedRenderWavAssets } from "./wav-render-inputs";

function wave(sampleRate: number, channels: number, sampleCount: number,
  sample: (index: number, channel: number) => number, oddChunk = false) {
  const fmt = oddChunk ? 22 : 12, data = fmt + 24, block = channels * 2;
  const bytes = Buffer.alloc(data + 8 + sampleCount * block);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVE", 8);
  if (oddChunk) { bytes.write("JUNK", 12); bytes.writeUInt32LE(1, 16); bytes[20] = 19; }
  bytes.write("fmt ", fmt); bytes.writeUInt32LE(16, fmt + 4); bytes.writeUInt16LE(1, fmt + 8);
  bytes.writeUInt16LE(channels, fmt + 10); bytes.writeUInt32LE(sampleRate, fmt + 12);
  bytes.writeUInt32LE(sampleRate * block, fmt + 16); bytes.writeUInt16LE(block, fmt + 20); bytes.writeUInt16LE(16, fmt + 22);
  bytes.write("data", data); bytes.writeUInt32LE(sampleCount * block, data + 4);
  for (let i = 0; i < sampleCount; i++) for (let channel = 0; channel < channels; channel++)
    bytes.writeInt16LE(sample(i, channel), data + 8 + i * block + channel * 2);
  return bytes;
}

function pcm(bytes: Buffer) {
  for (let offset = 12; offset < bytes.length;) {
    const size = bytes.readUInt32LE(offset + 4), body = offset + 8;
    if (bytes.toString("ascii", offset, offset + 4) === "data") return bytes.subarray(body, body + size);
    offset = body + size + size % 2;
  }
  return assert.fail("Output WAV must contain PCM data");
}

const clip = (id: string, assetId: string, startFrame: number, durationFrames: number, gain?: number, inFrame?: number): Clip =>
  ({ id, assetId, startFrame, durationFrames, ...(gain === undefined ? {} : { gain }), ...(inFrame === undefined ? {} : { inFrame }) });

function timeline(fps: number, source: Record<string, Buffer>, narration: Clip[], background: Clip[]) {
  const project = createEmptyProject({ id: "p", name: "Mix", episodeId: "e", durationFrames: 60, fps });
  const assets = new Map<string, [string, string]>();
  for (const [id, bytes] of Object.entries(source)) {
    const hash = createHash("sha256").update(bytes).digest("hex");
    project.assets.push({ id, kind: "audio", uri: `artifact://sha256/${hash}`, contentHash: hash,
      metadata: { mediaType: "audio/wav", ...readPcmWav(bytes) } });
    assets.set(id, [`sha256:${hash}`, bytes.toString("base64")]);
  }
  project.sequences[0].trackIds = ["voice", "bed"];
  project.tracks = [
    { id: "voice", name: "Voice", kind: "audio", clipIds: narration.map(({ id }) => id) },
    { id: "bed", name: "Bed", kind: "audio", audioRole: "background", clipIds: background.map(({ id }) => id) },
  ];
  project.clips = [...narration, ...background];
  const request = (startFrame: number, durationFrames: number, ...included: string[]): ProjectGraphVideoRequest =>
    ({ project, revisionId: "revision", snapshotHash: "snapshot", startFrame, durationFrames,
      audioAssets: Object.fromEntries(included.map(id => assets.get(id)!)) });
  return (startFrame: number, durationFrames: number, ...included: string[]) => {
    const input = request(startFrame, durationFrames, ...included);
    return mixRenderAudio(input, verifiedRenderWavAssets(input));
  };
}

const boundary = (frame: number, fps: number) => Math.floor(frame * AUDIO_MIX_SAMPLE_RATE / fps);
const readStereo = (samples: Buffer, frame: number) => [samples.readInt16LE(frame * 4), samples.readInt16LE(frame * 4 + 2)];

test("stereo bed gains ramp with adjacent narration while mono narration keeps its legacy stereo level", async () => {
  assert.deepEqual([AUDIO_MIX_SAMPLE_RATE, BACKGROUND_DUCK_GAIN, BACKGROUND_DUCK_ATTACK_MS, BACKGROUND_DUCK_RELEASE_MS],
    [48_000, 0.25, 50, 150]);
  const fps = 100;
  const mix = timeline(fps, {
    bed: wave(48_000, 2, 23_000, (_i, channel) => channel ? -4_000 : 4_000, true),
    voice: wave(96_000, 1, 10_000, () => 12_000),
  }, [clip("voice-1", "voice", 8, 10, 0.5), clip("voice-2", "voice", 18, 6, 0.5), clip("muted", "voice", 42, 2, 0)],
  [clip("bed", "bed", 2, 46, 0.5)]);
  const results = await mix(0, 48, "bed", "voice");
  assert.equal(results.length, 1);
  const [{ clip: placed, bytes }] = results;
  assert.deepEqual([placed.startFrame, placed.durationFrames], [2, 46]);
  assert.deepEqual(readPcmWav(bytes), { channels: 2, sampleRate: 48_000, sampleCount: 22_080 });
  const samples = pcm(bytes), start = boundary(placed.startFrame, fps);
  const at = (frame: number, offset = 0) => readStereo(samples, boundary(frame, fps) + offset - start);
  const monoVoice = Math.round(12_000 * 0.5 * Math.SQRT1_2);
  const mixedWithBed = (bed: number) => [monoVoice + bed, monoVoice - bed];
  assert.deepEqual(at(8, -1), [2_000, -2_000]);
  assert.deepEqual(at(8), mixedWithBed(2_000));
  assert.deepEqual(at(8, 1_200), mixedWithBed(1_250));
  assert.deepEqual(at(13), mixedWithBed(500));
  assert.deepEqual(at(18), mixedWithBed(500), "adjacent narration must not restart ducking");
  assert.deepEqual(at(24), [500, -500]);
  assert.deepEqual(at(24, 3_600), [1_250, -1_250]);
  assert.deepEqual(at(39), [2_000, -2_000]);
  assert.deepEqual(at(43), [2_000, -2_000], "a zero-gain placement must not duck the bed");
});

test("trimmed mixed-rate PCM is byte-identical when requested as a non-grid-aligned crop, including release without narration bytes", async () => {
  const fps = 23;
  const mix = timeline(fps, {
    bed: wave(44_100, 2, 50_000, (i, channel) => (i % 1_111) * (channel ? 2 : -3), true),
    voice: wave(24_000, 1, 10_000, i => i % 2_000 - 1_000),
  }, [clip("voice", "voice", 8, 4, 1, 1)], [clip("bed", "bed", 2, 18, 1, 3)]);
  const [{ clip: wholeClip, bytes: whole }] = await mix(0, 22, "bed", "voice");
  for (const [start, length, ids] of [[9, 2, ["bed", "voice"]], [12, 5, ["bed"]]] as const) {
    const outputs = await mix(start, length, ...ids);
    assert.equal(outputs.length, 1);
    const [{ clip: partClip, bytes: part }] = outputs;
    assert.deepEqual([partClip.startFrame, partClip.durationFrames], [start, length]);
    const offset = boundary(wholeClip.startFrame, fps);
    assert.deepEqual(pcm(part), pcm(whole).subarray((boundary(start, fps) - offset) * 4,
      (boundary(start + length, fps) - offset) * 4));
  }
});

test("source trim is applied before linear interpolation and mono expands to unchanged left and right samples", async () => {
  const mix = timeline(30, { bed: wave(24_000, 1, 2_400, i => -4_000 + i * 10, true) }, [],
    [clip("bed", "bed", 4, 1, 1, 1)]);
  const [{ clip: placed, bytes }] = await mix(4, 1, "bed");
  assert.deepEqual([placed.startFrame, placed.durationFrames], [4, 1]);
  const samples = pcm(bytes);
  assert.deepEqual(readStereo(samples, 0), [4_000, 4_000]);
  assert.deepEqual(readStereo(samples, 1), [4_005, 4_005]);
  assert.deepEqual(readStereo(samples, 2), [4_010, 4_010]);
});

test("96 kHz downsampling retains the audible channel while rejecting an above-Nyquist tone", async () => {
  const rate = 96_000;
  const mix = timeline(30, { bed: wave(rate, 2, 9_600, (i, channel) =>
    Math.round(10_000 * Math.sin(2 * Math.PI * (channel ? 36_000 : 8_000) * i / rate))) }, [],
  [clip("bed", "bed", 0, 3)]);
  const [{ bytes }] = await mix(0, 3, "bed");
  const samples = pcm(bytes), power = [0, 0];
  for (let i = 200; i < 4_600; i++) readStereo(samples, i).forEach((sample, channel) => power[channel] += sample ** 2);
  const [audible, rejected] = power.map(value => Math.sqrt(value / 4_400));
  assert.ok(audible > 6_800 && audible < 7_300, `8 kHz RMS: ${audible}`);
  assert.ok(rejected < 100, `Aliased 36 kHz RMS: ${rejected}`);
});

test("overdriven sources can cancel before summation is saturated at both PCM16 limits", async () => {
  const mix = timeline(30, {
    voice: wave(48_000, 2, 4_800, (_i, channel) => channel ? -30_000 : 30_000),
    bed: wave(48_000, 2, 4_800, (_i, channel) => channel ? 25_000 : -25_000),
  }, [clip("voice", "voice", 0, 3, 2)], [clip("bed", "bed", 0, 3, 2)]);
  const [{ bytes }] = await mix(0, 3, "voice", "bed");
  assert.deepEqual(readStereo(pcm(bytes), 0), [10_000, -10_000]);
  assert.deepEqual(readStereo(pcm(bytes), 2_400), [32_767, -32_768]);
});

test("mixed output stays sparse across muted placements and joins adjacent audible placements", async () => {
  const mix = timeline(30, { wav: wave(48_000, 1, 1_600, () => 2_000) },
    [clip("voice", "wav", 2, 1)],
    [clip("first", "wav", 1, 1), clip("muted", "wav", 3, 1, 0), clip("last", "wav", 4, 1)]);
  const results = await mix(0, 8, "wav");
  assert.deepEqual(results.map(result => [result.clip.startFrame, result.clip.durationFrames]), [[1, 2], [4, 1]]);
  assert.deepEqual(await mix(3, 1, "wav"), []);
});
