type MarkerErrorCode = "TIMING_MARKER_NOT_FOUND" | "TIMING_MARKER_AMBIGUOUS" | "TIMING_MARKER_OFFSET";

export class TimingMarkerError extends Error {
  constructor(readonly code: MarkerErrorCode, message: string) {
    super(message);
    this.name = "TimingMarkerError";
  }
}

/** Use matching durations and sweeps to create source-rate markers and render-rate references. */
export function makeTimingMarker({ sampleRate, durationSamples, fromHz, toHz }: {
  sampleRate: number; durationSamples: number; fromHz: number; toHz: number;
}): Float64Array {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(durationSamples) || durationSamples < 16 ||
      ![fromHz, toHz].every(f => Number.isFinite(f) && f > 0 && f < sampleRate / 2))
    throw new RangeError("Invalid timing marker dimensions or sweep frequencies");
  const duration = durationSamples / sampleRate, taper = Math.max(1, durationSamples / 8);
  return Float64Array.from({ length: durationSamples }, (_, i) => {
    const time = i / sampleRate;
    const cycles = fromHz * time + (toHz - fromHz) * time * time / (2 * duration);
    const edge = Math.min(1, Math.min(i, durationSamples - 1 - i) / taper);
    return Math.sin(2 * Math.PI * cycles) * (1 - Math.cos(Math.PI * edge)) / 2;
  });
}

/** RMS over a decoded channel, with an explicit half-open sample interval. */
export function audioRms(samples: ArrayLike<number>, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > samples.length)
    throw new RangeError("Invalid decoded audio RMS interval");
  let squareSum = 0;
  for (let i = start; i < end; i++) {
    if (!Number.isFinite(samples[i])) throw new RangeError("Non-finite decoded audio sample");
    squareSum += samples[i] * samples[i];
  }
  return Math.sqrt(squareSum / (end - start));
}

function transform(real: Float64Array, imag: Float64Array, cos: Float64Array, sin: Float64Array, inverse = false) {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; (j & bit) !== 0; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = real[i], im = imag[i];
      real[i] = real[j]; imag[i] = imag[j]; real[j] = r; imag[j] = im;
    }
  }
  for (let width = 2; width <= n; width *= 2) {
    const half = width / 2, stride = n / width;
    for (let base = 0; base < n; base += width) {
      for (let offset = 0; offset < half; offset++) {
        const i = base + offset, j = i + half, k = offset * stride;
        const c = cos[k], s = inverse ? sin[k] : -sin[k];
        const r = real[j] * c - imag[j] * s, im = real[j] * s + imag[j] * c;
        real[j] = real[i] - r; imag[j] = imag[i] - im;
        real[i] += r; imag[i] += im;
      }
    }
  }
}

type MarkerOptions = {
  minCorrelation?: number; minRms?: number; distinctGapSamples?: number; ambiguityMargin?: number;
};

/**
 * Locate the best unambiguous signed match anywhere a complete template fits.
 * FFT linear convolution evaluates every sample offset, including offsets far from the authored cue.
 */
export function locateTimingMarker(decoded: ArrayLike<number>, template: ArrayLike<number>, options: MarkerOptions = {}) {
  const length = template.length;
  const { minCorrelation = 0.72, minRms = 0.006, distinctGapSamples = Math.ceil(length / 2), ambiguityMargin = 0.08 } = options;
  if (!Number.isSafeInteger(length) || length < 16 || !Number.isSafeInteger(decoded.length) || decoded.length < 0 ||
      !(minCorrelation > 0 && minCorrelation <= 1) || !(minRms > 0 && Number.isFinite(minRms)) ||
      !Number.isSafeInteger(distinctGapSamples) || distinctGapSamples < 1 || !(ambiguityMargin > 0 && ambiguityMargin < 1))
    throw new RangeError("Invalid timing marker template or match thresholds");
  if (decoded.length < length)
    throw new TimingMarkerError("TIMING_MARKER_NOT_FOUND", "Decoded channel is shorter than the timing marker");
  let n = 1;
  while (n < decoded.length + length - 1) n *= 2;
  if (n > 2 ** 23) throw new RangeError("Decoded timing analysis exceeds its FFT capacity");

  const real = new Float64Array(n), imag = new Float64Array(n);
  const reverse = new Float64Array(n), reverseImag = new Float64Array(n);
  const prefix = new Float64Array(decoded.length + 1), squares = new Float64Array(prefix.length);
  let templateSum = 0;
  for (let i = 0; i < length; i++) {
    if (!Number.isFinite(template[i])) throw new RangeError("Non-finite timing marker sample");
    templateSum += template[i];
  }
  const mean = templateSum / length;
  let templateEnergy = 0;
  for (let i = 0; i < length; i++) {
    const centered = template[i] - mean;
    reverse[length - 1 - i] = centered;
    templateEnergy += centered * centered;
  }
  if (!(templateEnergy > 0) || !Number.isFinite(templateEnergy)) throw new RangeError("Timing marker needs nonconstant finite energy");
  for (let i = 0; i < decoded.length; i++) {
    const value = decoded[i];
    if (!Number.isFinite(value)) throw new RangeError("Non-finite decoded audio sample");
    real[i] = value;
    prefix[i + 1] = prefix[i] + value; squares[i + 1] = squares[i] + value * value;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < cos.length; i++) {
    const angle = 2 * Math.PI * i / n;
    cos[i] = Math.cos(angle); sin[i] = Math.sin(angle);
  }
  transform(real, imag, cos, sin);
  transform(reverse, reverseImag, cos, sin);
  for (let i = 0; i < n; i++) {
    const r = real[i] * reverse[i] - imag[i] * reverseImag[i];
    imag[i] = real[i] * reverseImag[i] + imag[i] * reverse[i];
    real[i] = r;
  }
  transform(real, imag, cos, sin, true);

  const thresholdEnergy = length * minRms * minRms;
  const usedOffsets = decoded.length - length + 1;
  const correlations = new Float64Array(usedOffsets);
  let sample = -1, correlation = 0;
  for (let i = 0; i < usedOffsets; i++) {
    const sum = prefix[i + length] - prefix[i];
    const energy = squares[i + length] - squares[i] - sum * sum / length;
    if (energy < thresholdEnergy) continue;
    const dot = real[i + length - 1] / n;
    const score = Math.min(1, dot / Math.sqrt(templateEnergy * energy));
    correlations[i] = score;
    if (score > correlation) { sample = i; correlation = score; }
  }
  if (sample < 0 || correlation < minCorrelation)
    throw new TimingMarkerError("TIMING_MARKER_NOT_FOUND", "No complete timing marker met the confidence threshold");
  const projection = (real[sample + length - 1] / n) / templateEnergy;
  // A loud, truncated chirp may still correlate well overall. Require each third to retain
  // a meaningful projection so an edit that drops a substantial marker section fails closed.
  for (let section = 0; section < 3; section++) {
    const start = Math.floor(section * length / 3), end = Math.floor((section + 1) * length / 3);
    let sum = 0, decodedSum = 0, squareSum = 0, cross = 0;
    for (let i = start; i < end; i++) {
      const x = template[i], y = decoded[sample + i];
      sum += x; decodedSum += y; squareSum += x * x; cross += x * y;
    }
    const sectionEnergy = squareSum - sum * sum / (end - start);
    if (sectionEnergy > templateEnergy * 1e-3 &&
        cross - sum * decodedSum / (end - start) < sectionEnergy * projection * 0.20)
      throw new TimingMarkerError("TIMING_MARKER_NOT_FOUND", "Timing marker is incomplete");
  }
  let competingSample: number | null = null, competingCorrelation = 0;
  for (let i = 0; i < usedOffsets; i++) {
    if (Math.abs(sample - i) >= distinctGapSamples && correlations[i] > competingCorrelation) {
      competingSample = i; competingCorrelation = correlations[i];
    }
  }
  if (competingSample !== null && competingCorrelation >= minCorrelation && correlation - competingCorrelation < ambiguityMargin)
    throw new TimingMarkerError("TIMING_MARKER_AMBIGUOUS", `Timing marker matched at both samples ${sample} and ${competingSample}`);
  return { sample, correlation, competingSample, competingCorrelation, rms: audioRms(decoded, sample, sample + length) };
}

/** Check the signed timing error only after an independent full-channel search. */
export function verifyTimingMarker(decoded: ArrayLike<number>, template: ArrayLike<number>, options: MarkerOptions & {
  expectedSample: number; maxErrorSamples: number;
}) {
  const { expectedSample, maxErrorSamples } = options;
  if (!Number.isSafeInteger(expectedSample) || expectedSample < 0 || !Number.isSafeInteger(maxErrorSamples) || maxErrorSamples < 0)
    throw new RangeError("Invalid expected sample or timing tolerance");
  const measured = locateTimingMarker(decoded, template, options), errorSamples = measured.sample - expectedSample;
  if (Math.abs(errorSamples) > maxErrorSamples)
    throw new TimingMarkerError("TIMING_MARKER_OFFSET",
      `Timing marker found at sample ${measured.sample}, expected ${expectedSample} ± ${maxErrorSamples}`);
  return { ...measured, expectedSample, errorSamples };
}
