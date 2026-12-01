import { setImmediate } from "node:timers/promises";
import type { Clip } from "../contracts/project";
import type { ProjectGraphVideoRequest } from "../contracts/renderer";
import { firstSequenceAudioClips } from "./project-timeline";
import { pcmWavData } from "./wav-input";
import type { verifiedRenderWavAssets } from "./wav-render-inputs";

export const AUDIO_MIX_SAMPLE_RATE = 48_000;
export const BACKGROUND_DUCK_GAIN = 0.25;
export const BACKGROUND_DUCK_ATTACK_MS = 50;
export const BACKGROUND_DUCK_RELEASE_MS = 150;

const attackSlope = (1 - BACKGROUND_DUCK_GAIN) / (AUDIO_MIX_SAMPLE_RATE * BACKGROUND_DUCK_ATTACK_MS / 1000);
const releaseSlope = (1 - BACKGROUND_DUCK_GAIN) / (AUDIO_MIX_SAMPLE_RATE * BACKGROUND_DUCK_RELEASE_MS / 1000);
const gainOf = (clip: Clip) => clip.gain ?? 1;
const endOf = (clip: Clip) => clip.startFrame + clip.durationFrames;
const compareStart = (a: Clip, b: Clip) => a.startFrame - b.startFrame;

function stereoWave(sampleCount: number) {
  const size = sampleCount * 4, bytes = Buffer.alloc(size + 44);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(AUDIO_MIX_SAMPLE_RATE, 24); bytes.writeUInt32LE(AUDIO_MIX_SAMPLE_RATE * 4, 28);
  bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(size, 40);
  return bytes;
}

// A fixed Blackman-windowed low-pass reduces aliasing when higher-rate sources are reduced to 48 kHz.
const phases = 32, radius = 12;
function downsampleKernel(rate: number) {
  const cutoff = 0.95 * AUDIO_MIX_SAMPLE_RATE / rate;
  return Array.from({ length: phases + 1 }, (_, phase) => {
    const weights = Array.from({ length: 2 * radius + 1 }, (_, i) => {
      const x = i - radius - phase / phases;
      if (Math.abs(x) >= radius) return 0;
      const window = 0.42 + 0.5 * Math.cos(Math.PI * x / radius) + 0.08 * Math.cos(2 * Math.PI * x / radius);
      return window * (x === 0 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x));
    });
    const sum = weights.reduce((a, b) => a + b, 0);
    return weights.map(weight => weight / sum);
  });
}

function pcmSource(bytes: Buffer, kernels: Map<number, number[][]>) {
  const { channels, sampleRate, sampleCount, dataOffset } = pcmWavData(bytes);
  let kernel = kernels.get(sampleRate);
  if (!kernel && sampleRate > AUDIO_MIX_SAMPLE_RATE) {
    kernel = downsampleKernel(sampleRate);
    kernels.set(sampleRate, kernel);
  }
  const read = (sample: number, channel: number) => bytes.readInt16LE(dataOffset +
    (Math.min(sampleCount - 1, Math.max(0, sample)) * channels + (channels === 1 ? 0 : channel)) * 2);
  return {
    channels,
    sampleRate,
    at(position: number, channel: number) {
      const sample = Math.floor(position), fraction = position - sample;
      if (!kernel) {
        const value = read(sample, channel);
        return fraction === 0 ? value : value + (read(sample + 1, channel) - value) * fraction;
      }
      const weights = kernel[Math.round(fraction * phases)];
      let value = 0;
      for (let i = 0; i < weights.length; i++) value += weights[i] * read(sample + i - radius, channel);
      return value;
    },
  };
}

type Window = { start: number; end: number };
function orderedSampler<T extends Window>(windows: T[]) {
  let index = 0;
  return (sample: number) => {
    while (index < windows.length && windows[index].end <= sample) index++;
    const current = windows[index];
    return current && current.start <= sample ? current : undefined;
  };
}

function duckEnvelope(windows: Window[]) {
  const segments: (Window & { startGain: number; endGain: number })[] = [];
  for (const window of windows) {
    const previous = segments.at(-1);
    const startGain = previous ? Math.min(1, previous.endGain + (window.start - previous.end) * releaseSlope) : 1;
    const endGain = Math.max(BACKGROUND_DUCK_GAIN, startGain - (window.end - window.start) * attackSlope);
    segments.push({ ...window, startGain, endGain });
  }
  let index = -1;
  return (sample: number) => {
    while (segments[index + 1]?.start <= sample) index++;
    const segment = segments[index];
    if (!segment) return 1;
    return sample < segment.end
      ? Math.max(BACKGROUND_DUCK_GAIN, segment.startGain - (sample - segment.start) * attackSlope)
      : Math.min(1, segment.endGain + (sample - segment.end) * releaseSlope);
  };
}

const pcm16 = (value: number) => Math.max(-32768, Math.min(32767, Math.round(value)));

/** Mix the requested video range, leaving the immutable snapshot and approved WAVs untouched. */
export async function mixRenderAudio(request: ProjectGraphVideoRequest, audio: ReturnType<typeof verifiedRenderWavAssets>) {
  request.signal?.throwIfAborted();
  if (!audio.backgroundClips.length) return [];
  const fps = request.project.sequences[0].fps, rate = BigInt(AUDIO_MIX_SAMPLE_RATE), timebase = BigInt(fps);
  const startFrame = request.startFrame, endFrame = startFrame + request.durationFrames;
  // A single absolute clock preserves sample boundaries when the same timeline is delivered as a subrange.
  const base = BigInt(startFrame) * rate / timebase;
  const sampleAt = (frame: number) => Number(BigInt(frame) * rate / timebase - base);
  const windowFor = (clip: Clip): Window => ({ start: sampleAt(clip.startFrame), end: sampleAt(endOf(clip)) });
  const pcm = new Map<string, ReturnType<typeof pcmSource>>(), kernels = new Map<number, number[][]>();
  const forBus = (placements: typeof audio.clips, centerMono = false) => orderedSampler(placements.filter(({ clip }) => gainOf(clip) > 0)
    .sort((a, b) => compareStart(a.clip, b.clip)).map(({ clip, source }) => {
      let wave = pcm.get(source.artifactId);
      if (!wave) {
        wave = pcmSource(audio.files.get(source.artifactId)!, kernels);
        pcm.set(source.artifactId, wave);
      }
      // Match the legacy FFmpeg mono narration upmix so adding a bed doesn't make a voice 3 dB louder.
      const gain = gainOf(clip) * (centerMono && wave.channels === 1 ? Math.SQRT1_2 : 1);
      return { ...windowFor(clip), wave, gain, sourceStart: (clip.inFrame ?? 0) * wave.sampleRate / fps };
    }));
  const narration = forBus(audio.clips, true), background = forBus(audio.backgroundClips);
  // Preceding narration can affect the release even when its WAV is outside the requested range.
  const duckAt = duckEnvelope(firstSequenceAudioClips(request.project).map(({ clip }) => clip)
    .filter(clip => gainOf(clip) > 0 && clip.startFrame < endFrame).sort(compareStart).map(windowFor));

  // Coalesce only touching/overlapping audible spans, so long silent gaps don't require WAV buffers.
  const groups: Window[] = [];
  for (const { clip } of [...audio.clips, ...audio.backgroundClips].filter(({ clip }) => gainOf(clip) > 0)
    .sort((a, b) => compareStart(a.clip, b.clip))) {
    const start = Math.max(startFrame, clip.startFrame), end = Math.min(endFrame, endOf(clip)), previous = groups.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else groups.push({ start, end });
  }
  const mixed: { clip: Clip; bytes: Buffer }[] = [];
  for (const group of groups) {
    request.signal?.throwIfAborted();
    const first = sampleAt(group.start), last = sampleAt(group.end), bytes = stereoWave(last - first);
    for (let sample = first, offset = 44; sample < last; sample++, offset += 4) {
      if (request.signal && (sample - first) % 65_536 === 0) await setImmediate(undefined, { signal: request.signal });
      const voice = narration(sample), bed = background(sample);
      const voicePos = voice ? voice.sourceStart + (sample - voice.start) * voice.wave.sampleRate / AUDIO_MIX_SAMPLE_RATE : 0;
      const bedPos = bed ? bed.sourceStart + (sample - bed.start) * bed.wave.sampleRate / AUDIO_MIX_SAMPLE_RATE : 0;
      const bedGain = bed ? bed.gain * duckAt(sample) : 0;
      for (let channel = 0; channel < 2; channel++) {
        const value = (voice ? voice.wave.at(voicePos, channel) * voice.gain : 0) +
          (bed ? bed.wave.at(bedPos, channel) * bedGain : 0);
        bytes.writeInt16LE(pcm16(value), offset + channel * 2);
      }
    }
    const id = "render-mix-" + mixed.length;
    mixed.push({ clip: { id, assetId: id, startFrame: group.start, durationFrames: group.end - group.start }, bytes });
  }
  return mixed;
}
