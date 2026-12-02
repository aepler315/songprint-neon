// Audio -> descriptor.
//
// The descriptor is two independent sets of measurements, split by what they
// are invariant to:
//
//   STRUCTURE  what the COMPOSITION fixes: which pitch classes sound, moment
//              by moment, relative to the song's own tonal centre. Built to
//              ignore loudness, tone, instrumentation, tuning and key.
//
//   FLAVOUR    what the RECORDING fixes: tone balance over time, loudness
//              contour, stereo width, tuning, absolute key.
//
// There is no hash and no random number anywhere. Every output is a continuous
// function of the samples, which is the whole point: a hash turns "almost the
// same audio" into "completely different output"; a continuous measurement
// turns it into "almost the same output".
import { createFft, hann, resample, dctMatrix } from './dsp.js';

export const DESCRIPTOR_VERSION = 2;

/** Canonical analysis rate. Everything is resampled to this first. */
export const RATE = 22050;
/** 372 ms window: resolves semitones down to about C3, leans on harmonics below. */
export const WINDOW = 8192;
export const HOP = 2048;
/** One structure/flavour sample per second of music. */
export const SLICE_SECONDS = 1.0;
/** Each slice averages a Hann window this many slices wide. */
const SLICE_SPAN = 3.0;

/** Pitch bands: one per semitone, C2 (65 Hz) .. B6 (1976 Hz). Above that is
 *  mostly cymbals and overtones; below it the FFT cannot separate semitones. */
const MIDI_LO = 36, PITCH_BANDS = 60;
/** Cepstral lifter: pitch-domain DCT coefficients below this are discarded.
 *  They describe the broad spectral envelope -- i.e. the instrument, not the
 *  notes (Mueller & Ewert's CRP idea). */
const LIFTER = 28;
/** Log compression strength for pitch-band energy. */
const GAMMA = 10;
/** How much of the song's average level is added to each frame's own level
 *  before normalising: loud frames become level-free, near-silent frames fade
 *  toward "no tonal content" instead of being amplified into noise. */
const LEVEL_FLOOR = 0.2;

/** Tone bands: log-spaced, 50 Hz .. 8 kHz -- inside what every common lossy
 *  codec keeps, so a re-encode cannot move the colour. */
const TONE_BANDS = 24, TONE_LO = 50, TONE_HI = 8000;

/** Angle of each pitch class on the circle of fifths (C=0, G=1/12 turn, ...). */
export function fifthsAngle(pc) { return (2 * Math.PI * ((7 * pc) % 12)) / 12; }

function mixdown(channels) {
  const n = channels[0].length;
  if (channels.length === 1) return { mid: channels[0], side: null, width: 0 };
  const a = channels[0], b = channels[1];
  const mid = new Float32Array(n);
  const side = new Float32Array(n);
  let midP = 0, sideP = 0;
  for (let i = 0; i < n; i++) {
    const m = 0.5 * (a[i] + b[i]);
    const s = 0.5 * (a[i] - b[i]);
    mid[i] = m; side[i] = s;
    midP += m * m; sideP += s * s;
  }
  const total = midP + sideP;
  const width = total > 0 ? sideP / total : 0;
  return { mid, side: sideP > total * 1e-10 ? side : null, width };
}

/** 1-pole DC blocker (fc = 15 Hz) so vinyl/live DC offset cannot break gating. */
function dcBlock(input) {
  const out = new Float32Array(input.length);
  const a = Math.exp((-2 * Math.PI * 15) / RATE);
  let xPrev = input[0] ?? 0, yPrev = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = x - xPrev + a * yPrev;
    xPrev = x; yPrev = y;
    out[i] = y;
  }
  return out;
}

/** Exact 6-comparison median of 5 numbers (zero allocation, Lipschitz-1). */
function median5(a, b, c, d, e) {
  let t;
  if (a > b) { t = a; a = b; b = t; }
  if (c > d) { t = c; c = d; d = t; }
  if (a > c) { t = a; a = c; c = t; t = b; b = d; d = t; }
  if (b > e) { t = b; b = e; e = t; }
  if (b > c) { t = b; b = c; c = t; t = e; e = d; d = t; }
  return c < e ? c : e;
}

/** Raised-cosine crossfade: a value at fractional position x is shared between
 *  floor(x) and floor(x)+1 with weights that sum to one. */
function splitWeights(x) {
  const i = Math.floor(x);
  const f = x - i;
  const w1 = Math.sin((Math.PI / 2) * f) ** 2;
  return [i, 1 - w1, w1];
}

/**
 * Global tuning offset, in semitones within [-0.5, 0.5).
 *
 * Each spectral peak in 200..2000 Hz votes with how far it sits from the
 * nearest equal-tempered pitch, weighted by magnitude (not power) so a single
 * loud bass or kick cannot hijack the phasor.
 */
function estimateTuning(mid, side, fft, win) {
  const re = new Float64Array(WINDOW), im = new Float64Array(WINDOW);
  const binHz = RATE / WINDOW;
  const k0 = Math.ceil(200 / binHz), k1 = Math.floor(2000 / binHz);
  const mag = new Float64Array(k1 + 2);
  let sx = 0, sy = 0;
  const frames = Math.floor((mid.length - WINDOW) / HOP) + 1;
  for (let f = 0; f < frames; f += 4) {
    const off = f * HOP;
    if (side) {
      for (let i = 0; i < WINDOW; i++) {
        const w = win[i];
        re[i] = mid[off + i] * w;
        im[i] = side[off + i] * w;
      }
      fft(re, im);
      for (let k = k0 - 1; k <= k1 + 1; k++) {
        const nk = WINDOW - k;
        const r0 = 0.5 * (re[k] + re[nk]), i0 = 0.5 * (im[k] - im[nk]);
        const r1 = 0.5 * (im[k] + im[nk]), i1 = 0.5 * (re[nk] - re[k]);
        mag[k] = r0 * r0 + i0 * i0 + r1 * r1 + i1 * i1;
      }
    } else {
      for (let i = 0; i < WINDOW; i++) { re[i] = mid[off + i] * win[i]; im[i] = 0; }
      fft(re, im);
      for (let k = k0 - 1; k <= k1 + 1; k++) mag[k] = re[k] * re[k] + im[k] * im[k];
    }
    for (let k = k0; k <= k1; k++) {
      const b = mag[k];
      if (b <= mag[k - 1] || b < mag[k + 1] || b <= 0) continue;
      const la = Math.log(mag[k - 1] + 1e-30), lb = Math.log(b), lc = Math.log(mag[k + 1] + 1e-30);
      const denom = la - 2 * lb + lc;
      const delta = denom < 0 ? (0.5 * (la - lc)) / denom : 0;
      const pitch = 12 * Math.log2(((k + delta) * binHz) / 440);
      const dev = pitch - Math.round(pitch);
      const w = Math.sqrt(b);
      sx += w * Math.cos(2 * Math.PI * dev);
      sy += w * Math.sin(2 * Math.PI * dev);
    }
  }
  return Math.atan2(sy, sx) / (2 * Math.PI);
}

/**
 * @param {Float32Array[]} channels decoded audio, one array per channel
 * @param {number} sampleRate rate of `channels`
 * @returns descriptor, or null when the audio carries nothing to measure
 */
export function analyze(channels, sampleRate, opts = {}) {
  const prepared = prepare(channels, sampleRate);
  return prepared ? analyzeSignal(prepared.signal, prepared.width, { ...opts, side: prepared.side }) : null;
}

/** Mix to mid/side and resample to RATE: the part of the work that depends on
 *  the container, done once. */
export function prepare(channels, sampleRate) {
  if (!channels?.length || !channels[0]?.length || !(sampleRate > 0)) return null;
  const { mid, side, width } = mixdown(channels);
  return {
    signal: resample(mid, sampleRate, RATE),
    side: side ? resample(side, sampleRate, RATE) : null,
    width,
  };
}

/**
 * Cut silence from both ends, to 10 ms. Computing active mean only over
 * non-silent blocks ensures arbitrary lead-in/out padding never shifts the gate.
 */
function trimSilence(midIn, sideIn) {
  const mid = dcBlock(midIn);
  const side = sideIn ? dcBlock(sideIn) : null;
  const block = Math.round(RATE / 100);
  const blocks = Math.floor(mid.length / block);
  if (blocks < 1) return null;
  const power = new Float64Array(blocks);
  let maxP = 0;
  for (let b = 0; b < blocks; b++) {
    let p = 0;
    for (let i = b * block, e = i + block; i < e; i++) {
      p += mid[i] * mid[i] + (side ? side[i] * side[i] : 0);
    }
    power[b] = p;
    if (p > maxP) maxP = p;
  }
  if (!(maxP > 0)) return null;
  const activeFloor = maxP * 1e-6;
  let activeSum = 0, activeCount = 0;
  for (let b = 0; b < blocks; b++) {
    if (power[b] > activeFloor) { activeSum += power[b]; activeCount++; }
  }
  const gate = (activeSum / Math.max(1, activeCount)) * 1e-5;
  let first = 0, last = blocks - 1;
  while (first < last && power[first] < gate) first++;
  while (last > first && power[last] < gate) last--;
  const a = first * block, z = (last + 1) * block;
  return { mid: mid.subarray(a, z), side: side ? side.subarray(a, z) : null };
}

/** Descriptor from a mid (and optional side) signal already at RATE. */
export function analyzeSignal(input, width = 0, { lifter = LIFTER, side: sideIn = null } = {}) {
  const validSide = sideIn && sideIn.length === input.length ? sideIn : null;
  const trimmed = trimSilence(input, validSide);
  if (!trimmed) return null;
  const { mid, side } = trimmed;
  const frames = Math.floor((mid.length - WINDOW) / HOP) + 1;
  if (frames < 8) return null;

  const fft = createFft(WINDOW);
  const win = hann(WINDOW);
  const binHz = RATE / WINDOW;
  const tuning = estimateTuning(mid, side, fft, win);

  // Bin -> pitch band and bin -> tone band maps.
  const kHi = Math.min(WINDOW / 2 - 1, Math.ceil(TONE_HI / binHz) + 1);
  const pIdx = new Int16Array(kHi + 1).fill(-2), pW0 = new Float32Array(kHi + 1), pW1 = new Float32Array(kHi + 1);
  const tIdx = new Int16Array(kHi + 1).fill(-2), tW0 = new Float32Array(kHi + 1), tW1 = new Float32Array(kHi + 1);
  const toneStep = Math.log2(TONE_HI / TONE_LO) / TONE_BANDS;
  for (let k = 1; k <= kHi; k++) {
    const hz = k * binHz;
    const pitch = 69 + 12 * Math.log2(hz / 440) - tuning - MIDI_LO;
    if (pitch > -1 && pitch < PITCH_BANDS) {
      const [i, w0, w1] = splitWeights(pitch);
      pIdx[k] = i; pW0[k] = w0; pW1[k] = w1;
    }
    const tone = Math.log2(hz / TONE_LO) / toneStep - 0.5;
    if (tone > -1 && tone < TONE_BANDS) {
      const [i, w0, w1] = splitWeights(tone);
      tIdx[k] = i; tW0[k] = w0; tW1[k] = w1;
    }
  }

  const pitchE = new Float32Array(frames * PITCH_BANDS);
  const toneE = new Float32Array(frames * TONE_BANDS);
  const framePower = new Float64Array(frames);
  const re = new Float64Array(WINDOW), im = new Float64Array(WINDOW);
  const spec0 = new Float64Array(kHi + 1), spec1 = new Float64Array(kHi + 1);

  const accumFrame = (f, spec) => {
    const pRow = f * PITCH_BANDS, tRow = f * TONE_BANDS;
    let total = 0;
    for (let k = 1; k <= kHi; k++) {
      const e = spec[k];
      let i = pIdx[k];
      if (i >= -1) {
        if (i >= 0) pitchE[pRow + i] += e * pW0[k];
        if (i + 1 < PITCH_BANDS) pitchE[pRow + i + 1] += e * pW1[k];
      }
      i = tIdx[k];
      if (i >= -1) {
        if (i >= 0) toneE[tRow + i] += e * tW0[k];
        if (i + 1 < TONE_BANDS) toneE[tRow + i + 1] += e * tW1[k];
        total += e;
      }
    }
    framePower[f] = total;
  };

  if (side) {
    // Stereo dual-real FFT: packs mid in re, side in im.
    // |M|^2 + |S|^2 = 0.5 * (|L|^2 + |R|^2), immune to stereo phase inversion.
    for (let f = 0; f < frames; f++) {
      const off = f * HOP;
      for (let i = 0; i < WINDOW; i++) {
        const w = win[i];
        re[i] = mid[off + i] * w;
        im[i] = side[off + i] * w;
      }
      fft(re, im);
      for (let k = 1; k <= kHi; k++) {
        const nk = WINDOW - k;
        const r0 = 0.5 * (re[k] + re[nk]), i0 = 0.5 * (im[k] - im[nk]);
        const r1 = 0.5 * (im[k] + im[nk]), i1 = 0.5 * (re[nk] - re[k]);
        spec0[k] = r0 * r0 + i0 * i0 + r1 * r1 + i1 * i1;
      }
      accumFrame(f, spec0);
    }
  } else {
    // Mono dual-frame FFT: packs frames f and f+1 into one complex FFT (2x faster).
    for (let f = 0; f < frames; f += 2) {
      const off0 = f * HOP;
      const hasNext = f + 1 < frames;
      if (hasNext) {
        const off1 = (f + 1) * HOP;
        for (let i = 0; i < WINDOW; i++) {
          const w = win[i];
          re[i] = mid[off0 + i] * w;
          im[i] = mid[off1 + i] * w;
        }
        fft(re, im);
        for (let k = 1; k <= kHi; k++) {
          const nk = WINDOW - k;
          const r0 = 0.5 * (re[k] + re[nk]), i0 = 0.5 * (im[k] - im[nk]);
          const r1 = 0.5 * (im[k] + im[nk]), i1 = 0.5 * (re[nk] - re[k]);
          spec0[k] = r0 * r0 + i0 * i0;
          spec1[k] = r1 * r1 + i1 * i1;
        }
        accumFrame(f, spec0);
        accumFrame(f + 1, spec1);
      } else {
        for (let i = 0; i < WINDOW; i++) { re[i] = mid[off0 + i] * win[i]; im[i] = 0; }
        fft(re, im);
        for (let k = 1; k <= kHi; k++) spec0[k] = re[k] * re[k] + im[k] * im[k];
        accumFrame(f, spec0);
      }
    }
  }

  let songPower = 0;
  for (let f = 0; f < frames; f++) songPower += framePower[f];
  songPower /= frames;
  if (!(songPower > 0)) return null;
  const first = 0, last = frames - 1;

  // Continuous harmonic-percussive soft mask on pitch bands: suppresses drums
  // and broadband crowd noise while preserving sustained pitched content.
  const harmPitch = new Float32Array(pitchE.length);
  for (let f = 0; f < frames; f++) {
    const f0 = Math.max(0, f - 2), f1 = Math.max(0, f - 1);
    const f3 = Math.min(frames - 1, f + 1), f4 = Math.min(frames - 1, f + 2);
    const row = f * PITCH_BANDS;
    for (let b = 0; b < PITCH_BANDS; b++) {
      const h = median5(
        pitchE[f0 * PITCH_BANDS + b],
        pitchE[f1 * PITCH_BANDS + b],
        pitchE[row + b],
        pitchE[f3 * PITCH_BANDS + b],
        pitchE[f4 * PITCH_BANDS + b],
      );
      const p = median5(
        b >= 2 ? pitchE[row + b - 2] : 0,
        b >= 1 ? pitchE[row + b - 1] : 0,
        pitchE[row + b],
        b + 1 < PITCH_BANDS ? pitchE[row + b + 1] : 0,
        b + 2 < PITCH_BANDS ? pitchE[row + b + 2] : 0,
      );
      const h2 = h * h, p2 = p * p;
      harmPitch[row + b] = pitchE[row + b] * (h2 / (h2 + p2 + 1e-30));
    }
  }

  // Per-frame pitch-band shape: level-normalised, log-compressed.
  let songPitch = 0;
  const framePitch = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let b = 0; b < PITCH_BANDS; b++) s += harmPitch[f * PITCH_BANDS + b];
    framePitch[f] = s / PITCH_BANDS;
    songPitch += framePitch[f];
  }
  songPitch /= frames;
  if (!(songPitch > 0)) return null;
  for (let f = 0; f < frames; f++) {
    const norm = framePitch[f] + LEVEL_FLOOR * songPitch;
    for (let b = 0; b < PITCH_BANDS; b++) {
      const i = f * PITCH_BANDS + b;
      harmPitch[i] = Math.log(1 + (GAMMA * harmPitch[i]) / norm);
    }
  }

  // Lifter + fold, as one 12 x PITCH_BANDS matrix. Removing the low cepstral
  // coefficients also removes the mean, so every folded vector sums to zero:
  // what is left is "which pitch classes stand out", not "how much sound".
  const dct = dctMatrix(PITCH_BANDS);
  const fold = new Float64Array(12 * PITCH_BANDS);
  for (let b = 0; b < PITCH_BANDS; b++) {
    const pc = (MIDI_LO + b) % 12;
    for (let j = 0; j < PITCH_BANDS; j++) {
      let low = 0;
      for (let n = 0; n < lifter; n++) low += dct[n * PITCH_BANDS + b] * dct[n * PITCH_BANDS + j];
      fold[pc * PITCH_BANDS + j] += (b === j ? 1 : 0) - low;
    }
  }

  // Slices are exactly SLICE_SECONDS long and counted from the first sound.
  const frameSeconds = HOP / RATE;
  const frameOffset = (0.5 * WINDOW) / RATE - 0.5 * frameSeconds;
  const t0 = 0, t1 = mid.length / RATE;
  const dt = SLICE_SECONDS;
  const slices = Math.max(1, Math.ceil(t1 / dt - 1e-9));
  const lastFraction = Math.min(1, Math.max(1e-3, t1 / dt - (slices - 1)));
  const chroma = new Float32Array(slices * 12);
  const tone = new Float32Array(slices * 3);
  const meanPitch = new Float64Array(PITCH_BANDS);
  const meanTone = new Float64Array(TONE_BANDS);
  const toneFloor = songPower * 1e-7 / TONE_BANDS;
  const halfSpan = 0.5 * SLICE_SPAN * dt;
  for (let s = 0; s < slices; s++) {
    const centre = t0 + (s + 0.5) * dt;
    const fa = Math.max(first, Math.ceil((centre - halfSpan - frameOffset) / frameSeconds - 0.5));
    const fb = Math.min(last, Math.floor((centre + halfSpan - frameOffset) / frameSeconds - 0.5));
    meanPitch.fill(0); meanTone.fill(0);
    let wsum = 0, power = 0;
    for (let f = fa; f <= fb; f++) {
      const x = ((f + 0.5) * frameSeconds + frameOffset - centre) / halfSpan;
      const w = 0.5 + 0.5 * Math.cos(Math.PI * x);
      wsum += w;
      for (let b = 0; b < PITCH_BANDS; b++) meanPitch[b] += w * harmPitch[f * PITCH_BANDS + b];
      for (let b = 0; b < TONE_BANDS; b++) meanTone[b] += w * toneE[f * TONE_BANDS + b];
      power += w * framePower[f];
    }
    if (wsum > 0) {
      for (let b = 0; b < PITCH_BANDS; b++) meanPitch[b] /= wsum;
      for (let b = 0; b < TONE_BANDS; b++) meanTone[b] /= wsum;
      power /= wsum;
    }
    for (let pc = 0; pc < 12; pc++) {
      let v = 0;
      for (let b = 0; b < PITCH_BANDS; b++) v += fold[pc * PITCH_BANDS + b] * meanPitch[b];
      chroma[s * 12 + pc] = v;
    }
    // Tone: first two cepstral coefficients of the band spectrum in dB.
    let tilt = 0, curve = 0;
    for (let b = 0; b < TONE_BANDS; b++) {
      const db = 10 * Math.log10(meanTone[b] + toneFloor);
      tilt += db * Math.cos((Math.PI * (b + 0.5)) / TONE_BANDS);
      curve += db * Math.cos((2 * Math.PI * (b + 0.5)) / TONE_BANDS);
    }
    tone[s * 3] = (2 * tilt) / TONE_BANDS;
    tone[s * 3 + 1] = (2 * curve) / TONE_BANDS;
    tone[s * 3 + 2] = 10 * Math.log10(power / songPower + 1e-7);
  }

  let sq = 0;
  for (let i = 0; i < chroma.length; i++) sq += chroma[i] * chroma[i];
  const scale = Math.sqrt(sq / chroma.length);
  if (!(scale > 0)) return null;
  for (let i = 0; i < chroma.length; i++) chroma[i] /= scale;

  let cx = 0, cy = 0;
  const profile = new Float32Array(12);
  for (let s = 0; s < slices; s++) {
    for (let pc = 0; pc < 12; pc++) {
      const v = chroma[s * 12 + pc];
      if (v > 0) profile[pc] += v / slices;
    }
  }
  for (let pc = 0; pc < 12; pc++) {
    cx += profile[pc] * Math.cos(fifthsAngle(pc));
    cy += profile[pc] * Math.sin(fifthsAngle(pc));
  }
  let psum = 0;
  for (let pc = 0; pc < 12; pc++) psum += profile[pc];

  return {
    version: DESCRIPTOR_VERSION,
    durationSeconds: t1 - t0,
    slices,
    sliceSeconds: dt,
    lastFraction,
    chroma,
    tone,
    keyAngle: Math.atan2(cy, cx),
    keyStrength: psum > 0 ? Math.hypot(cx, cy) / psum : 0,
    tuningCents: tuning * 100,
    stereoWidth: width,
    profile,
  };
}