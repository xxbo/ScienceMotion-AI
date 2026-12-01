import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CreativeAssetImport, CreativeHost, CreativeSession, SnapshotReceipt } from "../src/contracts/creative-host";
import type { Clip } from "../src/contracts/project";
import type { TimelinePatchOperation } from "../src/contracts/project-patch";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { verifyDeliveryVideo } from "../src/platform/creative-delivery-media";
import { openCreativeHost } from "../src/platform/creative-host";
import { audioRms, locateTimingMarker, makeTimingMarker, verifyTimingMarker } from "../src/platform/decoded-audio-timing";
import type { ProjectSnapshot } from "../src/platform/project-snapshots";

const output = resolve("out/decoded-audio-timing");
const names = ["evidence.json", "timing-full.mp4", "timing-crop.mp4", "timing-crop-worker.mp4",
  "narration-markers.wav", "background-markers.wav", "snapshot.json"];
await mkdir(output, { recursive: true });
for (const file of names) await rm(join(output, file), { force: true });

const temp = await mkdtemp(join(tmpdir(), "sciencemotion-decoded-timing-")), directory = join(temp, "host");
const artifacts = new FileSystemArtifactStore(join(directory, "artifacts"));
const fps = 23, rate = 48_000, durationFrames = 72, width = 240, height = 136;
const profile = { width, height, fps, durationFrames };
const full = { startFrame: 0, durationFrames }, crop = { startFrame: 15, durationFrames: 29 };
type Range = typeof full;
const projectId = "decoded-audio-timing", runId = "p2-6-c-decoded-timing";
const policy = { markerErrorSamples: 4, maxAacPaddingSamples: 1025, aacEdgeGuardSamples: 1024, offClipRms: 0.003,
  maxAacTailRms: 0.010 };
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", profile, policy,
  fixture: "Synthetic chirps in separate stereo lanes, not spoken narration or music." };
let host: CreativeHost | undefined, calls = 0;

const roleDefinitions = [
  { role: "narration", channel: 0, sampleRate: 44_100, sourceFrames: 49, file: names[4], amplitude: 0.56,
    clip: { id: "voice-clip", assetId: "voice", startFrame: 20, durationFrames: 30, inFrame: 7, gain: 0.78 } },
  { role: "background", channel: 1, sampleRate: 32_000, sourceFrames: 73, file: names[5], amplitude: 0.63,
    clip: { id: "bed-clip", assetId: "bed", startFrame: 8, durationFrames: 54, inFrame: 11, gain: 0.75 } },
] as const satisfies readonly { role: "narration" | "background"; channel: 0 | 1; sampleRate: number; sourceFrames: number;
  file: string; amplitude: number; clip: Clip }[];
type Role = typeof roleDefinitions[number]["role"];
type Marker = {
  id: string; role: Role; anchorFrame: number; offsetMs: number; fromHz: number; toHz: number;
  discarded?: "source-pre-trim" | "source-post-trim";
};
const markers: readonly Marker[] = [
  { id: "voice-before-trim", role: "narration", anchorFrame: 17, offsetMs: 0, fromHz: 1000, toHz: 3700, discarded: "source-pre-trim" },
  { id: "voice-in", role: "narration", anchorFrame: 20, offsetMs: 0, fromHz: 700, toHz: 1700 },
  { id: "voice-middle", role: "narration", anchorFrame: 34, offsetMs: 8, fromHz: 1850, toHz: 3350 },
  { id: "voice-crop-out", role: "narration", anchorFrame: 44, offsetMs: -24, fromHz: 2100, toHz: 950 },
  { id: "voice-out", role: "narration", anchorFrame: 50, offsetMs: -40, fromHz: 700, toHz: 2600 },
  { id: "voice-after-trim", role: "narration", anchorFrame: 52, offsetMs: 0, fromHz: 4500, toHz: 2550, discarded: "source-post-trim" },
  { id: "bed-before-trim", role: "background", anchorFrame: 6, offsetMs: 0, fromHz: 1750, toHz: 500, discarded: "source-pre-trim" },
  { id: "bed-in", role: "background", anchorFrame: 8, offsetMs: 0, fromHz: 500, toHz: 1250 },
  { id: "bed-crop-in", role: "background", anchorFrame: 15, offsetMs: -15, fromHz: 1400, toHz: 2400 },
  { id: "bed-middle", role: "background", anchorFrame: 32, offsetMs: 7, fromHz: 1700, toHz: 650 },
  { id: "bed-crop-out", role: "background", anchorFrame: 44, offsetMs: -25, fromHz: 950, toHz: 2450 },
  { id: "bed-out", role: "background", anchorFrame: 62, offsetMs: -40, fromHz: 2450, toHz: 1150 },
  { id: "bed-after-trim", role: "background", anchorFrame: 65, offsetMs: 0, fromHz: 3650, toHz: 4500, discarded: "source-post-trim" },
];
const visuals = [
  { id: "quiet-head", startFrame: 0, endFrame: 8, color: [31, 57, 79] },
  { id: "bed-lead", startFrame: 8, endFrame: 20, color: [156, 51, 49] },
  { id: "narration-overlap", startFrame: 20, endFrame: 50, color: [34, 129, 81] },
  { id: "bed-tail", startFrame: 50, endFrame: 62, color: [36, 88, 167] },
  { id: "quiet-tail", startFrame: 62, endFrame: 72, color: [48, 47, 77] },
] as const;
const subtitle = { startFrame: 20, durationFrames: 30, text: "Narration timing cue" };
const save = (file: string, json: unknown) => writeFile(join(output, file), JSON.stringify(json, null, 2) + "\n");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jobStates = new Set(["queued", "running", "stopping", "publishing"]);

function actor() {
  return host!.createSession({ projectId, permissions: ["project.read", "project.write", "snapshot.read", "snapshot.write", "artifact.write"],
    toolIds: ["project.create", "project.scene.create", "graphics.2d.shape.create", "assets.import", "timeline.edit",
      "project.snapshot.save", "project.snapshot.inspect", "render.video"] });
}
async function invoke<T>(session: CreativeSession, toolId: string, input: unknown) {
  const result = await session.invoke({ runId, callId: String(++calls), toolVersion: "1.0.0", toolId, input });
  assert.ok(result.ok, toolId + ": " + JSON.stringify(result.diagnostics));
  return result.output as T;
}

function chirp(marker: Marker, sampleRate: number) {
  return makeTimingMarker({ sampleRate, durationSamples: sampleRate * .040, fromHz: marker.fromHz, toHz: marker.toHz });
}

function createSource(definition: typeof roleDefinitions[number]) {
  const { clip, channel, sampleRate, sourceFrames, file, amplitude } = definition;
  const samples = Math.ceil(sourceFrames * sampleRate / fps), bytes = Buffer.alloc(44 + samples * 4);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 4, 28);
  bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(samples * 4, 40);
  const descriptors = markers.filter(marker => marker.role === definition.role).map(marker => {
    const inSample = (clip.inFrame + marker.anchorFrame - clip.startFrame) * sampleRate / fps;
    const sourceSample = Math.round(inSample + marker.offsetMs * sampleRate / 1000);
    const wave = chirp(marker, sampleRate);
    assert.ok(sourceSample >= 0 && sourceSample + wave.length <= samples);
    for (let i = 0; i < wave.length; i++) {
      const offset = 44 + (sourceSample + i) * 4 + channel * 2;
      assert.equal(bytes.readInt16LE(offset), 0, "Fixture markers must not overlap");
      bytes.writeInt16LE(Math.round(wave[i] * amplitude * 32767), offset);
    }
    const sourceIn = clip.inFrame * sampleRate / fps, sourceOut = (clip.inFrame + clip.durationFrames) * sampleRate / fps;
    if (marker.discarded === "source-pre-trim") assert.ok(sourceSample + wave.length < sourceIn);
    else if (marker.discarded === "source-post-trim") assert.ok(sourceSample > sourceOut);
    else assert.ok(sourceSample >= sourceIn - 1 && sourceSample + wave.length <= sourceOut + 1);
    return { ...marker, sourceSample, sourceSamples: wave.length };
  });
  return { bytes, samples, filename: file, descriptors, definition };
}

const sources = roleDefinitions.map(createSource);
const ffprobe = <T>(path: string, args: string[]): T => JSON.parse(execFileSync("ffprobe",
  ["-v", "error", "-protocol_whitelist", "file,pipe", ...args, "-of", "json", path],
  { encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024 })) as T;
const ffmpeg = (path: string, args: string[], maxBuffer: number) => execFileSync("ffmpeg",
  ["-v", "error", "-xerror", "-nostdin", "-threads", "1", "-protocol_whitelist", "file,pipe",
    "-i", path, ...args, "pipe:1"], { maxBuffer, timeout: 20_000 });
const timebase = (value: string) => {
  const [a, b] = value.split("/").map(Number);
  const seconds = a / b;
  assert.ok(Number.isFinite(seconds) && seconds > 0);
  return seconds;
};
const between = (value: number, reference: number, tolerance: number, label: string) =>
  assert.ok(Number.isFinite(value) && Math.abs(value - reference) <= tolerance,
    label + ": observed " + value + ", expected " + reference + " ±" + tolerance);

type Stream = { codec_type: string; codec_name: string; width?: number; height?: number; sample_rate?: string;
  channels?: number; start_pts: number; duration_ts: number; time_base: string };
type Packet = { pts: number; duration: number; side_data_list?: { side_data_type: string; skip_samples: number; discard_padding: number }[] };
type VideoFrame = { best_effort_timestamp: number; duration?: number; pkt_duration?: number };
type RejectedMarker = { id: string; role: Role; reason: string; samples: number; minCorrelation: number; minRms: number };

async function decode(artifactId: string, file: string, range: Range) {
  const path = join(output, file), bytes = await artifacts.read(artifactId);
  assert.ok(bytes);
  assert.equal(artifactId, "sha256:" + sha(bytes));
  await writeFile(path, bytes);

  const { streams, format } = ffprobe<{ streams: Stream[]; format: { format_name: string } }>(path, ["-show_entries",
    "format=format_name:stream=codec_type,codec_name,width,height,sample_rate,channels,start_pts,duration_ts,time_base"]);
  const v = streams.find(stream => stream.codec_type === "video");
  const a = streams.find(stream => stream.codec_type === "audio");
  assert.ok(format.format_name.split(",").includes("mp4") && v && a && streams.length === 2);
  assert.deepEqual([v.codec_name, v.width, v.height, a.codec_name, a.channels, Number(a.sample_rate)], ["h264", width, height, "aac", 2, rate]);
  const vt = timebase(v.time_base), at = timebase(a.time_base);
  assert.equal(at, 1 / rate);
  const { frames } = ffprobe<{ frames: VideoFrame[] }>(path, ["-select_streams", "v:0", "-show_frames",
    "-show_entries", "frame=best_effort_timestamp,duration,pkt_duration"]);
  assert.equal(frames.length, range.durationFrames, file + " actual frame count");
  const videoOrigin = frames[0].best_effort_timestamp * vt, audioOrigin = a.start_pts * at;
  const visibleSeconds = range.durationFrames / fps;
  between(videoOrigin, 0, vt, file + " video origin");
  between(audioOrigin, videoOrigin, 1 / rate, file + " presentation origin alignment");
  for (const [i, frame] of frames.entries()) {
    between(frame.best_effort_timestamp * vt - videoOrigin, i / fps, vt + 1e-12, file + " frame PTS " + i);
    assert.ok((frame.duration ?? frame.pkt_duration ?? 0) > 0);
  }
  between(v.duration_ts * vt, visibleSeconds, vt + 1e-12, file + " video duration");

  const stride = width * height * 3, videoBytes = stride * range.durationFrames;
  const rgb = ffmpeg(path, ["-map", "0:v:0", "-c:v", "rawvideo", "-threads", "1", "-pix_fmt", "rgb24",
    "-fps_mode", "passthrough", "-f", "rawvideo"], videoBytes + stride);
  assert.equal(rgb.length, videoBytes);
  const presented = frames.map((frame, i) => {
    const globalFrame = range.startFrame + i;
    const scene = visuals.find(layer => layer.startFrame <= globalFrame && globalFrame < layer.endFrame)!;
    const pixel = i * stride + (12 * width + 12) * 3;
    const rgbSample = Array.from(rgb.subarray(pixel, pixel + 3));
    rgbSample.forEach((value, k) => between(value, scene.color[k], 12, file + " shot color at frame " + globalFrame));
    let captionInk = 0;
    for (let j = i * stride + Math.floor(height * .64) * width * 3; j < (i + 1) * stride; j += 3) {
      if (rgb[j] >= 215 && rgb[j + 1] >= 215 && rgb[j + 2] >= 215) captionInk++;
    }
    const captionExpected = globalFrame >= subtitle.startFrame && globalFrame < subtitle.startFrame + subtitle.durationFrames;
    assert.ok(captionExpected ? captionInk > 25 : captionInk === 0, file + " caption boundary at " + globalFrame + " ink=" + captionInk);
    return { globalFrame, pts: frame.best_effort_timestamp, sceneId: scene.id, rgbSample, captionInk };
  });

  const { packets } = ffprobe<{ packets: Packet[] }>(path, ["-select_streams", "a:0", "-show_packets",
    "-show_entries", "packet=pts,duration:packet_side_data=side_data_type,skip_samples,discard_padding"]);
  const first = packets[0], last = packets.at(-1)!;
  const skipSamples = first.side_data_list?.find(item => item.side_data_type === "Skip Samples")?.skip_samples ?? 0;
  const discardPadding = last.side_data_list?.find(item => item.side_data_type === "Skip Samples")?.discard_padding ?? 0;
  assert.equal(first.pts + skipSamples, a.start_pts, file + " AAC priming must not shift presented audio");
  for (const [i, packet] of packets.entries()) {
    assert.ok(Number.isSafeInteger(packet.pts) && packet.duration > 0);
    if (i > 0) assert.equal(packet.pts, packets[i - 1].pts + packets[i - 1].duration, file + " AAC packet gap");
  }
  const nominalSamples = Math.round((v.duration_ts * vt + videoOrigin - audioOrigin) * rate);
  const pcm = ffmpeg(path, ["-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le"], (nominalSamples + 4096) * 4);
  const decodedSamples = pcm.length / 4, tailSamples = decodedSamples - nominalSamples;
  assert.ok(Number.isSafeInteger(decodedSamples) && tailSamples >= -1 && tailSamples <= policy.maxAacPaddingSamples,
    file + " AAC sample count vs. video: " + JSON.stringify({ decodedSamples, nominalSamples, tailSamples }));
  assert.ok(Math.abs(a.duration_ts - nominalSamples) <= policy.maxAacPaddingSamples, file + " AAC stream duration differs from video");
  const packetTailSamples = last.pts + last.duration - discardPadding - a.start_pts - nominalSamples;
  const decodedPastPacketSamples = tailSamples - packetTailSamples;
  assert.ok(decodedPastPacketSamples >= -1 && decodedPastPacketSamples <= policy.maxAacPaddingSamples,
    file + " AAC packet metadata differs from decoded count");

  const lanes = [new Float64Array(decodedSamples), new Float64Array(decodedSamples)];
  for (let i = 0; i < decodedSamples; i++) {
    lanes[0][i] = pcm.readInt16LE(4 * i) / 32768;
    lanes[1][i] = pcm.readInt16LE(4 * i + 2) / 32768;
  }
  const measured = [], offClip = [], cropOmissionWitnesses = [];
  const rejected: RejectedMarker[] = [];
  for (const { definition: { role, channel, clip, sampleRate }, descriptors } of sources) {
    const lane = lanes[channel];
    for (const descriptor of descriptors) {
      const { id, anchorFrame, sourceSample, discarded } = descriptor;
      const template = chirp(descriptor, rate);
      const markerTimeSeconds = clip.startFrame / fps + sourceSample / sampleRate - clip.inFrame / fps;
      // Calculate independently from the authored trim, measured presentation origins and the marker's actual native WAV offset.
      const expectedSeconds = videoOrigin - audioOrigin + markerTimeSeconds - range.startFrame / fps;
      const raw = Math.round(expectedSeconds * rate);
      const head = Math.max(0, -raw), end = Math.min(template.length, nominalSamples - raw);
      function rejectMarker(wave: Float64Array, reason: string, minCorrelation: number) {
        const minRms = .01;
        assert.throws(() => locateTimingMarker(lane, wave, { minCorrelation, minRms }),
          { code: "TIMING_MARKER_NOT_FOUND" }, file + " played discarded " + id + " (" + reason + ")");
        rejected.push({ id, role, reason, samples: wave.length, minCorrelation, minRms });
      }
      if (discarded || end <= head) {
        rejectMarker(template, discarded ?? "outside-crop", .78);
        continue;
      }
      assert.ok(end - head >= rate * .020, "Cropped marker must leave at least 20 ms: " + id);
      const expectedSample = raw + head;
      const result = verifyTimingMarker(lane, template.subarray(head, end), {
        expectedSample, maxErrorSamples: policy.markerErrorSamples, minCorrelation: .72, minRms: .01,
      });
      const anchor = presented.find(frame => frame.globalFrame === anchorFrame);
      const nearestVideoFrame = Math.min(range.durationFrames - 1, Math.max(0, Math.round((expectedSeconds + head / rate) * fps)));
      const videoIndex = anchor ? anchor.globalFrame - range.startFrame : nearestVideoFrame;
      const videoPts = frames[videoIndex].best_effort_timestamp * vt;
      const observedSeconds = audioOrigin + result.sample / rate;
      const targetSeconds = audioOrigin + expectedSample / rate;
      measured.push({ id, role, channel, anchorFrame, sourceSample, templateTrimHead: head,
        templateTrimTail: template.length - end, matchedSamples: end - head, ...result,
        videoAnchorFrame: range.startFrame + videoIndex, videoAnchorPtsSeconds: videoPts,
        expectedOffsetFromVideoMs: 1000 * (targetSeconds - videoPts),
        measuredOffsetFromVideoMs: 1000 * (observedSeconds - videoPts) });

      // Prove the omitted portions were present in the full delivery and do not match anywhere in the crop.
      // Use the interior of each cut-off portion, one millisecond away from the new edge.
      const startInCrop = Math.round((markerTimeSeconds - crop.startFrame / fps) * rate);
      const cropFramesToSamples = Math.round(crop.durationFrames * rate / fps);
      const cutHead = Math.max(0, -startInCrop), cutEnd = Math.min(template.length, cropFramesToSamples - startInCrop);
      if (cutEnd > cutHead) {
        const guard = rate / 1000;
        const pieces = [
          { reason: "crop-start-prefix", start: 0, end: cutHead - guard },
          { reason: "crop-end-suffix", start: cutEnd + guard, end: template.length },
        ];
        for (const piece of pieces.filter(piece => piece.end - piece.start >= rate * .010)) {
          const omitted = template.subarray(piece.start, piece.end);
          if (range.startFrame === crop.startFrame) rejectMarker(omitted, piece.reason, .90);
          else cropOmissionWitnesses.push({ id, role, reason: piece.reason, templateStart: piece.start, samples: omitted.length,
            ...verifyTimingMarker(lane, omitted, { expectedSample: raw + piece.start, maxErrorSamples: policy.markerErrorSamples,
              minCorrelation: .90, minRms: .01 }) });
        }
      }
    }
    const off = [
      { before: true, start: 0, end: Math.min(nominalSamples, Math.floor((clip.startFrame - range.startFrame) * rate / fps) - policy.aacEdgeGuardSamples) },
      { before: false, start: Math.max(0, Math.ceil((clip.startFrame + clip.durationFrames - range.startFrame) * rate / fps) + policy.aacEdgeGuardSamples), end: Math.min(decodedSamples, nominalSamples) },
    ];
    for (const span of off.filter(span => span.end > span.start)) {
      const rms = audioRms(lane, span.start, span.end);
      assert.ok(rms <= policy.offClipRms, file + " sound outside " + role + " placement " + JSON.stringify({ ...span, rms }));
      offClip.push({ role, ...span, rms });
    }
  }
  // Prove that the crop actually cuts through sounding marker waveforms, not just through silence.
  if (range.startFrame === crop.startFrame) {
    assert.equal(measured.filter(marker => marker.templateTrimHead > 0 && marker.expectedSample === 0).length, 1);
    assert.equal(measured.filter(marker => marker.templateTrimTail > 0).length, 2);
    assert.equal(rejected.filter(marker => marker.reason === "crop-start-prefix").length, 1);
    assert.equal(rejected.filter(marker => marker.reason === "crop-end-suffix").length, 2);
    assert.equal(presented.find(frame => frame.captionInk > 25)?.globalFrame, subtitle.startFrame);
  } else {
    assert.equal(measured.length, markers.filter(marker => !marker.discarded).length);
    assert.equal(cropOmissionWitnesses.length, 3);
    assert.deepEqual(presented.filter(frame => frame.captionInk > 25).map(frame => frame.globalFrame),
      Array.from({ length: subtitle.durationFrames }, (_, i) => i + subtitle.startFrame));
  }
  const tailRms = tailSamples > 0 ? lanes.map(lane => audioRms(lane, nominalSamples, decodedSamples)) : [0, 0];
  assert.ok(tailRms.every(rms => rms <= policy.maxAacTailRms), file + " AAC padding contained fixture signal");
  const delivery = await verifyDeliveryVideo(path, profile, range, true, AbortSignal.timeout(20_000));
  assert.equal(delivery.rgbHash, sha(rgb));
  assert.equal(delivery.audio?.pcmHash, sha(pcm));
  return { artifactId, file, range, streams, videoFrames: presented, rgbHash: sha(rgb), pcmHash: sha(pcm),
    packetCount: packets.length, firstPacketPts: first.pts, lastPacketPts: last.pts, skipSamples, discardPadding,
    nominalSamples, decodedSamples, tailSamples, tailRms, packetTailSamples, decodedPastPacketSamples,
    markers: measured, rejected, offClip, cropOmissionWitnesses };
}

try {
  evidence.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5_000 }).trim();
  const approvals: CreativeAssetImport[] = sources.map(s => ({ projectId, sourceId: s.definition.role,
    path: join(temp, s.filename), mediaType: "audio/wav" }));
  await Promise.all(sources.map((s, i) => writeFile(approvals[i].path, s.bytes)));
  host = await openCreativeHost({ directory, assetImports: approvals });
  const editor = actor();
  await invoke(editor, "project.create", { ...profile, name: "Decoded audio timing", episodeId: runId });
  for (const scene of visuals) {
    await invoke(editor, "project.scene.create", { sceneId: scene.id, name: scene.id, startFrame: scene.startFrame,
      durationFrames: scene.endFrame - scene.startFrame });
    const fill = "#" + scene.color.map(c => c.toString(16).padStart(2, "0")).join("");
    await invoke(editor, "graphics.2d.shape.create", { sceneId: scene.id, nodeId: scene.id + "-color", primitive: "rect",
      x: 0, y: 0, width, height, fill });
  }
  const inputs = [];
  let latest = "";
  for (const s of sources) {
    const { role, clip, sampleRate, channel } = s.definition;
    const { artifactId, revisionId } = await invoke<{ artifactId: string; revisionId: string }>(editor, "assets.import",
      { sourceId: role, assetId: clip.assetId, mediaType: "audio/wav" });
    latest = revisionId;
    const retained = await artifacts.read(artifactId);
    assert.ok(retained);
    assert.deepEqual(Buffer.from(retained), s.bytes);
    assert.equal(artifactId, "sha256:" + sha(s.bytes));
    await writeFile(join(output, s.filename), retained);
    inputs.push({ role, channel, sampleRate, samples: s.samples, file: s.filename, artifactId, sha256: sha(retained), clip,
      markers: s.descriptors });
  }
  const edits: TimelinePatchOperation[] = sources.map(({ definition: { clip, role } }) =>
    ({ op: "place-clip", trackId: role, audioRole: role, clip }));
  edits.push({ op: "set-caption", captionId: "narration-caption", caption: subtitle });
  const { revisionId } = await invoke<{ revisionId: string }>(editor, "timeline.edit", { baseRevisionId: latest, edits });
  const saved = await invoke<SnapshotReceipt>(editor, "project.snapshot.save", { snapshotId: "approved-timing", revisionId });
  const snapshot = await invoke<ProjectSnapshot>(editor, "project.snapshot.inspect", { snapshotId: saved.id });
  assert.equal(snapshot.contentHash, saved.contentHash);
  assert.equal(snapshot.document.revisions.at(-1)?.id, revisionId);
  for (const { definition: { clip, role } } of sources) {
    assert.deepEqual(snapshot.document.clips?.find(candidate => candidate.id === clip.id), clip);
    assert.equal(snapshot.document.tracks?.find(track => track.id === role)?.audioRole, role);
  }
  await save("snapshot.json", snapshot);
  Object.assign(evidence, { inputs, approval: { id: saved.id, contentHash: saved.contentHash, revisionId }, shots: visuals, subtitle });
  async function render(file: string, range: Range) {
    const { artifactId } = await invoke<{ artifactId: string }>(editor, "render.video", { snapshotId: saved.id, ...range });
    return decode(artifactId, file, range);
  }
  const fullReport = await render("timing-full.mp4", full);
  evidence.full = fullReport;
  const cropReport = await render("timing-crop.mp4", crop);
  evidence.crop = cropReport;
  // Compare complete and cropped witnesses by the authored timeline, never by shifting the decoded PCM.
  const rangeStartSamples = crop.startFrame * rate / fps;
  const alignment = cropReport.markers.map(marker => {
    const fullMarker = fullReport.markers.find(item => item.id === marker.id);
    assert.ok(fullMarker);
    const adjustedErrorSamples = marker.sample + rangeStartSamples - marker.templateTrimHead - fullMarker.sample;
    assert.ok(Math.abs(adjustedErrorSamples) <= policy.markerErrorSamples * 2 + 1,
      "Full versus crop does not represent the same sample position: " + marker.id);
    return { id: marker.id, adjustedErrorSamples };
  });

  await host.close();
  await Promise.all(approvals.map(({ path }) => rm(path)));
  for (const { path } of approvals) await assert.rejects(() => readFile(path), { code: "ENOENT" });
  host = await openCreativeHost({ directory, renderWorker: {}, renderJobs: { timeoutMs: 85_000 } });
  const reopened = actor();
  assert.deepEqual(await invoke(reopened, "project.snapshot.inspect", { snapshotId: saved.id }), snapshot);
  const { record: admitted } = await reopened.jobs.submit({ toolId: "render.video", toolVersion: "1.0.0",
    input: { snapshotId: saved.id, ...crop }, runId, callId: "timing-worker", submissionId: "timing-worker" });
  let job = admitted;
  const deadline = Date.now() + 95_000;
  while (jobStates.has(job.state)) {
    assert.ok(Date.now() < deadline, "Decoded timing job did not settle");
    await new Promise(resolve => setTimeout(resolve, 50));
    const current = await reopened.jobs.get(admitted.id);
    assert.ok(current);
    job = current;
  }
  assert.equal(job.state, "succeeded", JSON.stringify(job.diagnostic));
  assert.equal(job.outcomeUnknown, false);
  assert.deepEqual(job.input.snapshot, { id: saved.id, contentHash: saved.contentHash, revisionId });
  assert.ok(job.result);
  const workerReport = await decode(job.result.artifactId, "timing-crop-worker.mp4", crop);
  assert.deepEqual([workerReport.pcmHash, workerReport.rgbHash], [cropReport.pcmHash, cropReport.rgbHash]);
  const maxMarkerErrorSamples = Math.max(...[fullReport, cropReport, workerReport]
    .flatMap(report => [...report.markers, ...report.cropOmissionWitnesses].map(marker => Math.abs(marker.errorSamples))));
  Object.assign(evidence, { status: "passed", fullCropAlignment: alignment, worker: { ...workerReport, job },
    originalSourcesRemoved: true, foregroundWorkerMatch: true, maxMarkerErrorSamples });
  console.log("Verified decoded audio markers within " + maxMarkerErrorSamples + " samples of their 23fps video timeline.");
  console.log("Verified source trim, audible cropped edges, caption timing, and identical cropped PCM/RGB after worker reopen.");
} catch (error) {
  Object.assign(evidence, { status: "failed", failure: error instanceof Error ? error.stack : String(error) });
  throw error;
} finally {
  try { await host?.close(); }
  finally {
    try { await save("evidence.json", evidence); }
    finally { await rm(temp, { recursive: true, force: true }); }
  }
}
