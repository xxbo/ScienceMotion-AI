import assert from "node:assert/strict";
import test from "node:test";
import { audioRms, locateTimingMarker, makeTimingMarker, verifyTimingMarker } from "./decoded-audio-timing";

const rate = 48_000;
const sweep = (fromHz = 800, toHz = 2200, sampleRate = rate) =>
  makeTimingMarker({ sampleRate, durationSamples: sampleRate / 25, fromHz, toHz });
const scaled = (samples: ArrayLike<number>, gain: number) => Float64Array.from(samples, value => value * gain);

test("decoded matching scans all sample starts and rejects a marker outside the authored tolerance", () => {
  const marker = sweep(), samples = new Float64Array(30_000), start = 17_261;
  samples.set(scaled(marker, 0.2), start);
  const result = verifyTimingMarker(samples, marker, { expectedSample: start - 2, maxErrorSamples: 2 });
  assert.equal(result.sample, start);
  assert.equal(result.errorSamples, 2);
  assert.ok(result.correlation > 0.99999);
  assert.throws(() => verifyTimingMarker(samples, marker, { expectedSample: 150, maxErrorSamples: 240 }),
    { code: "TIMING_MARKER_OFFSET", message: /found at sample 17261/ });
});

test("decoded matching survives resampled, mixed, and low-level Gaussian-like signal noise", () => {
  const from = sweep(1_300, 2_800, 44_100), reference = sweep(1_300, 2_800);
  const start = 2_031, trace = new Float64Array(8_000);
  let state = 91;
  for (let i = 0; i < trace.length; i++) {
    const noise = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / (2 ** 32) - 0.5;
    };
    trace[i] = 0.024 * Math.sin(i * 2 * Math.PI * 351 / rate) + 0.006 * (noise() + noise() + noise());
  }
  for (let i = 0; i < reference.length; i++) {
    const position = i * 44_100 / rate, base = Math.floor(position), remainder = position - base;
    const interpolated = from[base] * (1 - remainder) + (from[base + 1] ?? 0) * remainder;
    trace[start + i] += 0.08 * interpolated;
  }
  const match = locateTimingMarker(trace, reference);
  assert.equal(match.sample, start);
  assert.ok(match.correlation > 0.92);
  assert.ok(match.rms > 0.05);
});

test("decoded matching refuses silence, reverberation below the signal floor, and an unrelated chirp", () => {
  const trace = new Float64Array(10_000), marker = sweep(1_200, 2_600);
  assert.throws(() => locateTimingMarker(trace, marker), { code: "TIMING_MARKER_NOT_FOUND" });
  trace.set(scaled(marker, 0.0004), 250);
  trace.set(sweep(4_600, 3_200), 4000);
  assert.throws(() => locateTimingMarker(trace, marker), { code: "TIMING_MARKER_NOT_FOUND" });
});

test("decoded matching rejects repeated markers instead of binding to the nearest expected cue", () => {
  const marker = sweep(), trace = new Float64Array(16_000);
  trace.set(scaled(marker, 0.30), 2100);
  trace.set(scaled(marker, 0.19), 10_021);
  assert.throws(() => verifyTimingMarker(trace, marker, { expectedSample: 2100, maxErrorSamples: 40 }),
    { code: "TIMING_MARKER_AMBIGUOUS" });
});

test("decoded matching rejects substantial truncation and can explicitly verify an expected partial chirp", () => {
  const marker = sweep(), keep = 2 * marker.length / 3, trace = new Float64Array(8000);
  trace.set(scaled(marker.subarray(0, keep), 0.2), 3600);
  assert.throws(() => locateTimingMarker(trace, marker), { code: "TIMING_MARKER_NOT_FOUND", message: /incomplete/ });
  const partial = verifyTimingMarker(trace, marker.subarray(0, keep), { expectedSample: 3600, maxErrorSamples: 0 });
  assert.equal(partial.errorSamples, 0);
  assert.ok(partial.correlation > 0.9999);
  assert.throws(() => locateTimingMarker(trace.subarray(0, 800), marker), { code: "TIMING_MARKER_NOT_FOUND" });
});

test("decoded matching preserves endpoints and RMS uses explicit half-open bounds", () => {
  const marker = sweep(), trace = new Float64Array(7680);
  trace.set(scaled(marker, 0.20), trace.length - marker.length);
  const match = locateTimingMarker(trace, marker);
  assert.equal(match.sample, trace.length - marker.length);
  assert.equal(audioRms(trace, 0, match.sample), 0);
  assert.equal(audioRms(Float64Array.of(0, 1, 0, 3), 1, 3), Math.sqrt(1 / 2));
  assert.throws(() => audioRms(trace, 1, 1), RangeError);
  assert.throws(() => audioRms(trace, -1, 2), RangeError);
});
