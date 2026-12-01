import assert from "node:assert/strict";
import test from "node:test";
import { verifyShortAudio } from "../../scripts/fixtures/p26d-audio-evidence";
import type { Clip } from "../contracts/project";

const sampleRate = 48_000, fps = 25, samplesPerFrame = sampleRate / fps, durationFrames = 96;
const count = durationFrames * samplesPerFrame;
const speech = (i: number) => Math.round(11_000 * Math.sin(i * .089 + i ** 2 * .00000029));
const stereoBed = (i: number) => Math.round(4_000 * Math.sin(i * .018 + i ** 2 * .00000007));
const openings = [6, 33, 60];
const narration: Clip[] = openings.map((startFrame, i) => ({ id: "voice-" + i, assetId: "narration",
  startFrame, durationFrames: 19, inFrame: [1, 24, 37][i], gain: .85 }));
const background: Clip = { id: "score", assetId: "score", startFrame: 0, durationFrames, gain: .65 };

function wav(channels: 1 | 2, value: (i: number, ch: number) => number) {
  const bytes = Buffer.alloc(44 + count * channels * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * channels * 2, 28);
  bytes.writeUInt16LE(channels * 2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < count; i++) for (let ch = 0; ch < channels; ch++) bytes.writeInt16LE(value(i, ch), 44 + (i * channels + ch) * 2);
  return bytes;
}

const voiceBytes = wav(1, speech), bedBytes = wav(2, (i, ch) => ch === 0 ? stereoBed(i) : -stereoBed(i));
const input = { sampleRate, fps, stems: [...narration.map(clip => ({ role: "narration" as const, clip, bytes: voiceBytes })),
  { role: "background" as const, clip: background, bytes: bedBytes }] };

function signal({ missingVoice = 0, missingBed = false, noDucking = false } = {}) {
  const pcm = Buffer.alloc(count * 4);
  for (let i = 0; i < count; i++) {
    const frame = Math.floor(i / samplesPerFrame);
    const voice = narration.find(clip => frame >= clip.startFrame && frame < clip.startFrame + clip.durationFrames);
    const mid = voice && voice.id !== "voice-" + (missingVoice - 1)
      ? speech(i + ((voice.inFrame ?? 0) - voice.startFrame) * samplesPerFrame) * voice.gain! * Math.SQRT1_2 : 0;
    const side = missingBed ? 0 : stereoBed(i) * background.gain! * (voice && !noDucking ? .25 : 1);
    pcm.writeInt16LE(Math.round(mid + side), i * 4); pcm.writeInt16LE(Math.round(mid - side), i * 4 + 2);
  }
  return pcm;
}

test("short audio witnesses trace all three trimmed voices and both stereo bed levels", () => {
  const r = verifyShortAudio({ ...input, pcm: signal() });
  assert.deepEqual(r.narration.map(v => v.clipId), ["voice-0", "voice-1", "voice-2"]);
  assert.ok(r.narration.every(v => v.correlation > .999));
  assert.ok(Math.abs(r.background.duckRatio - .25) < .001);
});

test("a short missing one narration cue or the background cannot pass on surviving audio alone", () => {
  assert.throws(() => verifyShortAudio({ ...input, pcm: signal({ missingVoice: 2 }) }), /voice-1 decoded witness/);
  assert.throws(() => verifyShortAudio({ ...input, pcm: signal({ missingBed: true }) }), /score decoded witness/);
});

test("a stereo bed present at full gain under narration does not satisfy the mix witness", () => {
  assert.throws(() => verifyShortAudio({ ...input, pcm: signal({ noDucking: true }) }), /score decoded witness gain/);
});
