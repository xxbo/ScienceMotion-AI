import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createEmptyProject } from "./empty-project";
import { readPcmWav, MAX_WAV_BYTES } from "./wav-input";
import { loadRenderWavAssets, verifiedRenderWavAssets } from "./wav-render-inputs";

function wave(sampleCount = 1) {
  const bytes = Buffer.alloc(54 + sampleCount * 4);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEJUNK", 8);
  bytes.writeUInt32LE(1, 16); bytes[20] = 10;
  bytes.write("fmt ", 22); bytes.writeUInt32LE(16, 26); bytes.writeUInt16LE(1, 30); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt32LE(48_000, 34); bytes.writeUInt32LE(192_000, 38); bytes.writeUInt16LE(4, 42); bytes.writeUInt16LE(16, 44);
  bytes.write("data", 46); bytes.writeUInt32LE(sampleCount * 4, 50);
  return bytes;
}

test("PCM WAV validation checks RIFF padding, format and complete sample frames", () => {
  const bytes = wave();
  assert.deepEqual(readPcmWav(bytes), { sampleRate: 48_000, channels: 2, sampleCount: 1 });
  assert.throws(() => readPcmWav(bytes.subarray(0, -1)), /complete 16-bit/);
  const compressed = Buffer.from(bytes);
  compressed.writeUInt16LE(3, 30);
  assert.throws(() => readPcmWav(compressed), /complete 16-bit/);
  const invalidAlign = Buffer.from(bytes);
  invalidAlign.writeUInt16LE(2, 42);
  assert.throws(() => readPcmWav(invalidAlign), /complete 16-bit/);
  assert.throws(() => readPcmWav(Buffer.alloc(MAX_WAV_BYTES + 1)), /supported byte limit/);
});

test("render audio verifies only the requested range's bytes, hashes and PCM metadata", () => {
  const bytes = wave(1600);
  const hash = createHash("sha256").update(bytes).digest("hex"), id = `sha256:${hash}`;
  const project = createEmptyProject({ id: "p", name: "P", episodeId: "e", durationFrames: 10 });
  project.assets.push({ id: "wave", kind: "audio", uri: `artifact://sha256/${hash}`, contentHash: hash,
    metadata: { mediaType: "audio/wav", ...readPcmWav(bytes) } });
  project.sequences[0].trackIds = ["voice"];
  project.tracks = [{ id: "voice", name: "Voice", kind: "audio", clipIds: ["clip"] }];
  project.clips = [{ id: "clip", assetId: "wave", startFrame: 3, durationFrames: 1 }];
  const range = { project, revisionId: "r", snapshotHash: "hash", startFrame: 3, durationFrames: 1 };
  const request = { ...range, audioAssets: { [id]: bytes.toString("base64") } };
  assert.deepEqual(verifiedRenderWavAssets(request).files.get(id), bytes);
  assert.equal(verifiedRenderWavAssets({ ...range, startFrame: 4 }).files.size, 0);
  assert.equal(verifiedRenderWavAssets({ ...range, sceneId: "scene" }).files.size, 0);
  assert.throws(() => verifiedRenderWavAssets(range), /does not match/);
  const swapped = Buffer.from(bytes);
  swapped[54] = 1;
  assert.throws(() => verifiedRenderWavAssets({ ...range, audioAssets: { [id]: swapped.toString("base64") } }), /snapshot hash/);
  project.assets[0].metadata!.sampleCount = 1601;
  assert.throws(() => verifiedRenderWavAssets(request), /hash or metadata/);
});

test("video collects background and narration WAVs once and keeps half-open range and scene isolation", async () => {
  const bytes = wave(4800);
  const hash = createHash("sha256").update(bytes).digest("hex"), id = `sha256:${hash}`;
  const project = createEmptyProject({ id: "p", name: "P", episodeId: "e", durationFrames: 10 });
  project.assets.push({ id: "wave", kind: "audio", uri: `artifact://sha256/${hash}`, contentHash: hash,
    metadata: { mediaType: "audio/wav", ...readPcmWav(bytes) } });
  project.sequences[0].trackIds = ["voice", "bed"];
  project.tracks = [
    { id: "voice", name: "Voice", kind: "audio", clipIds: ["voice-clip"] },
    { id: "bed", name: "Bed", kind: "audio", audioRole: "background", clipIds: ["bed-clip"] },
  ];
  project.clips = [
    { id: "voice-clip", assetId: "wave", startFrame: 2, durationFrames: 2 },
    { id: "bed-clip", assetId: "wave", startFrame: 3, durationFrames: 2, gain: 0.2 },
  ];
  const range = { project, revisionId: "r", snapshotHash: "hash", startFrame: 2, durationFrames: 1 };
  const fetched: string[] = [];
  const artifacts = { get: async (id: string) => ({ id, kind: "audio" as const, mediaType: "audio/wav", uri: `artifact://sha256/${hash}`,
    contentHash: hash, sizeBytes: bytes.length, createdAt: "2026-12-01T00:00:00Z" }),
    read: async (id: string) => { fetched.push(id); return bytes; } };
  const both = { ...range, durationFrames: 2 };
  const assets = await loadRenderWavAssets(both, artifacts);
  assert.deepEqual(fetched, [id]);
  const overlap = verifiedRenderWavAssets({ ...both, audioAssets: assets });
  assert.deepEqual(overlap.clips.map(({ clip }) => clip.id), ["voice-clip"]);
  assert.deepEqual(overlap.backgroundClips.map(({ clip }) => clip.id), ["bed-clip"]);
  assert.deepEqual(overlap.files.get(id), bytes);
  assert.throws(() => verifiedRenderWavAssets(both), { code: "HOST_WAV_INVALID" });
  await assert.rejects(() => loadRenderWavAssets(both, { ...artifacts, get: async () => undefined }), { code: "HOST_WAV_INVALID" });
  const bedOnly = verifiedRenderWavAssets({ ...both, startFrame: 4, durationFrames: 1, audioAssets: assets });
  assert.deepEqual(bedOnly.clips, []);
  assert.deepEqual(bedOnly.backgroundClips.map(({ clip }) => clip.id), ["bed-clip"]);
  const noBackground = verifiedRenderWavAssets({ ...range, audioAssets: { [id]: bytes.toString("base64") } });
  assert.deepEqual(noBackground.clips.map(({ clip }) => clip.id), ["voice-clip"]);
  assert.deepEqual(noBackground.backgroundClips, []);
  assert.deepEqual(noBackground.files.get(id), bytes);
  assert.equal(verifiedRenderWavAssets({ ...range, startFrame: 5 }).files.size, 0);
  assert.equal(verifiedRenderWavAssets({ ...range, startFrame: 3, sceneId: "scene" }).files.size, 0);
});
