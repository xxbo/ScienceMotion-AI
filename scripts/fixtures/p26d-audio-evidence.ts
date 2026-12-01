import assert from "node:assert/strict";
import type { Clip } from "../../src/contracts/project";
import { pcmWavData } from "../../src/platform/wav-input";

type Stem = { role: "narration" | "background"; clip: Clip; bytes: Buffer };
type Span = { start: number; end: number };
type Probe = { startSample: number; endSample: number; sourceRms: number; decodedRms: number; correlation: number; measuredGain: number };
const gainOf = (clip: Clip) => clip.gain ?? 1;

/** Prove both source roles survived a real AAC export, independent of the renderer's mixing implementation. */
export function verifyShortAudio({ pcm, sampleRate, fps, stems }: {
  pcm: Buffer; sampleRate: number; fps: number; stems: readonly Stem[];
}) {
  assert.equal(sampleRate, 48_000);
  assert.equal(pcm.length % 4, 0, "Expected interleaved stereo PCM16");
  const samplesPerChannel = pcm.length / 4, sampleAtFrame = (f: number) => Math.floor(f * sampleRate / fps);
  const samples = (ms: number) => Math.round(ms * sampleRate / 1000);
  const windowSamples = samples(250);
  const model = stems.map(({ role, clip, bytes }) => {
    const { channels, sampleRate: sourceRate, sampleCount, dataOffset } = pcmWavData(bytes);
    assert.equal(channels, role === "narration" ? 1 : 2);
    assert.ok(gainOf(clip) > 0);
    const start = sampleAtFrame(clip.startFrame), end = sampleAtFrame(clip.startFrame + clip.durationFrames);
    assert.ok(start >= 0 && end > start && end <= samplesPerChannel + 1);
    const at = (position: number, channel: number) => {
      const lower = Math.floor(position), fraction = position - lower;
      const read = (i: number) => bytes.readInt16LE(dataOffset + 2 * (channels * Math.min(sampleCount - 1, Math.max(0, i)) + channel));
      return (read(lower) * (1 - fraction) + read(lower + 1) * fraction) / 32768;
    };
    const sourceStart = (clip.inFrame ?? 0) * sourceRate / fps;
    return { role, clip, start, end, value: (i: number) => {
      const position = sourceStart + (i - start) * sourceRate / sampleRate;
      const left = at(position, 0);
      return role === "narration" ? left : (left - at(position, 1)) / 2;
    } };
  });
  const narration = model.filter(stem => stem.role === "narration").sort((a, b) => a.start - b.start);
  const background = model.filter(stem => stem.role === "background");
  assert.equal(narration.length, 3, "Expected three signed speech witnesses, one per shot");
  assert.equal(background.length, 1, "Expected one continuous stereo score");

  function strongest(stem: typeof model[number], labels: Span[], expectedGain: number): Probe {
    const side = stem.role === "background";
    let bestStart = -1, bestEnergy = 0;
    // Select by original stem alone, never by what made it through the export.
    for (const span of labels) {
      const left = Math.max(stem.start, span.start), right = Math.min(stem.end, span.end, samplesPerChannel);
      for (let start = left; start + windowSamples <= right; start += windowSamples / 2) {
        let energy = 0;
        for (let i = start; i < start + windowSamples; i++) energy += stem.value(i) ** 2;
        if (energy > bestEnergy) { bestStart = start; bestEnergy = energy; }
      }
    }
    assert.ok(bestStart >= 0, "No usable source-only witness window for " + stem.clip.id);
    const sourceRms = Math.sqrt(bestEnergy / windowSamples);
    assert.ok(sourceRms >= (side ? 0.003 : 0.025), "Source witness is too quiet for " + stem.clip.id + ": " + sourceRms);
    let decodedEnergy = 0, dot = 0;
    for (let i = bestStart; i < bestStart + windowSamples; i++) {
      const left = pcm.readInt16LE(4 * i), right = pcm.readInt16LE(4 * i + 2);
      const decoded = (side ? left - right : left + right) / 65536;
      decodedEnergy += decoded * decoded;
      dot += decoded * stem.value(i);
    }
    const correlation = dot / Math.sqrt(bestEnergy * decodedEnergy), measuredGain = dot / bestEnergy;
    assert.ok(correlation >= (side ? 0.83 : 0.93), stem.clip.id + " decoded witness correlation: " + correlation);
    assert.ok(Math.abs(measuredGain / expectedGain - 1) <= (side ? 0.30 : 0.17),
      stem.clip.id + " decoded witness gain: " + measuredGain + ", expected " + expectedGain);
    return { startSample: bestStart, endSample: bestStart + windowSamples, sourceRms,
      decodedRms: Math.sqrt(decodedEnergy / windowSamples), correlation, measuredGain };
  }

  const voiceWitnesses = narration.map(stem => {
    const expectedGain = gainOf(stem.clip) * Math.SQRT1_2;
    return { clipId: stem.clip.id, expectedGain, ...strongest(stem,
      [{ start: stem.start + samples(100), end: stem.end - samples(100) }], expectedGain) };
  });
  const quietSpans: Span[] = [];
  let nextStart = 0;
  for (const voice of narration) {
    quietSpans.push({ start: nextStart, end: voice.start - samples(20) });
    nextStart = voice.end + samples(170);
  }
  quietSpans.push({ start: nextStart, end: samplesPerChannel });
  const stem = background[0], bedGain = gainOf(stem.clip), duckGain = bedGain / 4;
  const unducked = strongest(stem, quietSpans, bedGain);
  const ducked = strongest(stem, narration.map(voice => ({ start: voice.start + samples(80), end: voice.end - samples(20) })), duckGain);
  const duckRatio = ducked.measuredGain / unducked.measuredGain;
  assert.ok(Math.abs(duckRatio - 0.25) <= 0.07, "Decoded bed ducking ratio: " + duckRatio);
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)) / 32768);
  assert.ok(peak > 0.05 && peak < 0.99, "Expected audible, unclipped decoded short");
  return { sampleRate, channels: 2, samplesPerChannel, peak, narration: voiceWitnesses,
    background: { clipId: stem.clip.id, unducked: { expectedGain: bedGain, ...unducked },
      ducked: { expectedGain: duckGain, ...ducked }, duckRatio } };
}
