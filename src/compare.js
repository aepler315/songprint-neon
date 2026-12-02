// How alike are two prints? Two separate answers, matching the two halves of
// the descriptor, so "same structure, different flavour" is a measurement
// rather than an impression.
import { growthField, sliceColours } from './render.js';

const GRID_T = 48, GRID_A = 72;

/**
 * The print's shape, sampled on a fixed grid. Every time ring is normalised
 * relative to its own mean radius and L2-normalised so the first half of the
 * song weighs equally with the outer rim instead of scaling as (t/T)^2.
 */
export function shapeSignature(desc) {
  const { field, rays, stride, slices } = growthField(desc, { rays: GRID_A });
  const rings = new Float32Array(GRID_T * GRID_A);
  const rim = new Float32Array(GRID_A);
  const last = desc.lastFraction ?? 1;
  const total = slices - 1 + last;

  for (let t = 0; t < GRID_T; t++) {
    const time = ((t + 1) / GRID_T) * total;
    const s0 = Math.min(slices - 1, Math.floor(time));
    const w = s0 === slices - 1 ? Math.min(1, (time - s0) / last) : time - s0;
    const row = t * GRID_A;
    let mean = 0;
    for (let j = 0; j < rays; j++) {
      const v = (1 - w) * field[j * stride + s0] + w * field[j * stride + s0 + 1];
      rings[row + j] = v;
      mean += v;
    }
    mean /= rays;
    let norm = 0;
    for (let j = 0; j < rays; j++) {
      const d = mean > 0 ? (rings[row + j] - mean) / mean : 0;
      rings[row + j] = d;
      norm += d * d;
    }
    const inv = norm > 0 ? 1 / Math.sqrt(norm) : 0;
    for (let j = 0; j < rays; j++) rings[row + j] *= inv;
  }
  rim.set(rings.subarray((GRID_T - 1) * GRID_A));
  return { rings, rim, keyStrength: desc.keyStrength ?? 0 };
}

/**
 * Circular angular alignment of two rims with a smooth prior centred on 0
 * scaled by tonal strength: absorbs keyAngle jitter on modal/weak-key tracks
 * without letting unrelated tonal songs falsely collide upside down.
 */
function bestAngularShift(sigA, sigB) {
  const strength = Math.min(sigA.keyStrength, sigB.keyStrength);
  let bestShift = 0, bestScore = -Infinity;
  for (let shift = 0; shift < GRID_A; shift++) {
    let dot = 0;
    for (let j = 0; j < GRID_A; j++) dot += sigA.rim[j] * sigB.rim[(j + shift) % GRID_A];
    const prior = 0.35 * strength * Math.cos((2 * Math.PI * shift) / GRID_A);
    const score = dot + prior;
    if (score > bestScore) { bestScore = score; bestShift = shift; }
  }
  return bestShift;
}

/**
 * Open-begin / open-end banded alignment over the 48x48 ring similarity matrix.
 * Tolerates ~15% added intros, trimmed outros, and local tempo drift while
 * remaining symmetric and bounded in [0, 2].
 */
export function structureSignatureDistance(sigA, sigB) {
  const shift = bestAngularShift(sigA, sigB);
  const sim = new Float32Array(GRID_T * GRID_T);
  for (let i = 0; i < GRID_T; i++) {
    const rA = i * GRID_A;
    for (let j = 0; j < GRID_T; j++) {
      const rB = j * GRID_A;
      let dot = 0;
      for (let k = 0; k < GRID_A; k++) dot += sigA.rings[rA + k] * sigB.rings[rB + ((k + shift) % GRID_A)];
      sim[i * GRID_T + j] = dot;
    }
  }

  const slack = 7; // ~15% start/end trim tolerance
  const band = slack + 4;
  // Fractional optimization: maximize score - mean * length, then
  // update the mean from the winning path (Dinkelbach iteration).
  const dp = new Float64Array(GRID_T * GRID_T);
  const len = new Uint16Array(GRID_T * GRID_T);
  let bestMean = -1;
  for (let iteration = 0; iteration < 128; iteration++) {
    dp.fill(-Infinity);
    len.fill(0);
    for (let k = 0; k <= slack; k++) {
      dp[k] = sim[k] - bestMean; len[k] = 1;
      dp[k * GRID_T] = sim[k * GRID_T] - bestMean; len[k * GRID_T] = 1;
    }
    for (let i = 1; i < GRID_T; i++) {
      for (let j = Math.max(1, i - band); j <= Math.min(GRID_T - 1, i + band); j++) {
        const idx = i * GRID_T + j;
        let prev = idx - GRID_T - 1, best = dp[prev];
        const up = dp[idx - GRID_T] - 0.08;
        if (up > best) { prev = idx - GRID_T; best = up; }
        const left = dp[idx - 1] - 0.08;
        if (left > best) { prev = idx - 1; best = left; }
        if (len[prev]) {
          dp[idx] = best + sim[idx] - bestMean;
          len[idx] = len[prev] + 1;
        }
      }
    }
    let end = -1;
    for (let k = GRID_T - 1 - slack; k < GRID_T; k++) {
      for (const idx of [(GRID_T - 1) * GRID_T + k, k * GRID_T + GRID_T - 1]) {
        if (len[idx] && (end < 0 || dp[idx] > dp[end])) end = idx;
      }
    }
    if (end < 0) return 2;
    const delta = dp[end] / len[end];
    bestMean += delta;
    if (Math.abs(delta) < 1e-12) break;
  }
  return Math.min(2, Math.max(0, 1 - bestMean));
}

/** 0 = identical geometry, 1 = unrelated, up to 2 = opposite. */
export function structureDistance(a, b) {
  return structureSignatureDistance(shapeSignature(a), shapeSignature(b));
}

/** Colour along the song, resampled continuously to a fixed length (OKLab). */
export function colourSignature(desc, n = 48) {
  const lab = sliceColours(desc);
  const out = new Float32Array(n * 3);
  const last = desc.lastFraction ?? 1;
  const total = desc.slices - 1 + last;
  for (let i = 0; i < n; i++) {
    const time = ((i + 0.5) / n) * total;
    const s0 = Math.min(desc.slices - 1, Math.floor(time));
    const s1 = Math.min(desc.slices - 1, s0 + 1);
    const w = s0 === desc.slices - 1 ? 0 : time - s0;
    for (let c = 0; c < 3; c++) {
      out[i * 3 + c] = (1 - w) * lab[s0 * 3 + c] + w * lab[s1 * 3 + c];
    }
  }
  return out;
}

/** Mean OKLab colour difference between two colour signatures (~0.02 is just visible). */
export function flavourSignatureDistance(ca, cb) {
  let sum = 0;
  const n = ca.length / 3;
  for (let i = 0; i < n; i++) {
    sum += Math.hypot(ca[i * 3] - cb[i * 3], ca[i * 3 + 1] - cb[i * 3 + 1], ca[i * 3 + 2] - cb[i * 3 + 2]);
  }
  return sum / n;
}

/** Mean OKLab colour difference along the song. About 0.02 is just visible. */
export function flavourDistance(a, b) {
  return flavourSignatureDistance(colourSignature(a), colourSignature(b));
}

/** Precompute both signatures once for fast O(n^2) comparisons. */
export function buildSignature(desc) {
  return { shape: shapeSignature(desc), colour: colourSignature(desc) };
}