// Descriptor -> image.
//
// The print is grown, not drawn. Picture a tree's cross-section: the song
// starts at the centre and every second of music adds one layer. Around the
// circle are the twelve pitch classes, in circle-of-fifths order, turned so
// the song's own tonal centre is at twelve o'clock. A layer is thicker in the
// directions of the notes that were sounding, thinner where there were none.
//
//   GEOMETRY  comes only from the structure half of the descriptor. Two
//             recordings of one composition add the same layers in the same
//             order, so they grow the same shape.
//   COLOUR    comes only from the flavour half: each layer is tinted by the
//             tone balance and loudness of the recording at that moment.
//
// The mapping is fixed and identical for every song. Nothing is looked up,
// seeded or chosen per song.
import { fifthsAngle } from './analyze.js';

/**
 * Growth gains. A layer's thickness in a given direction is
 *   exp(mean * songAverage + detail * (thisMoment - songAverage)).
 * `mean` sets how far the song's overall pitch-class balance pushes the
 * outline; `detail` sets how far each moment's harmony pushes its own layer
 * off that average -- the part that makes a chord sequence visible.
 * `kappa` is the angular sharpness of one pitch class (von Mises).
 */
export const GEOMETRY = { mean: 0.55, detail: 1.2, kappa: 8 };
/** One ridge per this many seconds of music. */
export const RIDGE_SECONDS = 2;
/** Ridges finer than this many pixels merge by octaves instead of aliasing. */
const RIDGE_MIN_PX = 5;

// Tone -> colour calibration: the centre and spread of tilt/curve over a
// reference library, so typical recordings span the gamut instead of
// crowding one corner. This is the instrument's white balance, the same for
// every song; see tools/eval.mjs.
export const TONE_CAL = { tilt0: 2.9, curve0: -1.7, tiltSpan: 5.0, curveSpan: 5.0 };
const CHROMA_MAX = 0.16;

/**
 * Cumulative growth field: for each ray, the radius reached after each slice.
 * Shared by the renderer and by compare.js, so "what the eye sees" and "what
 * the distance measures" are the same object.
 */
export function growthField(desc, { rays = 720 } = {}) {
  const { slices, chroma, keyAngle } = desc;
  const last = desc.lastFraction ?? 1;
  const { mean, detail, kappa } = GEOMETRY;
  const stride = slices + 1;
  const field = new Float32Array(rays * stride);
  const kernel = new Float64Array(12);
  const average = new Float64Array(12);
  for (let s = 0; s < slices; s++) for (let pc = 0; pc < 12; pc++) average[pc] += chroma[s * 12 + pc] / slices;
  let max = 0;
  for (let j = 0; j < rays; j++) {
    // Screen angle, clockwise from twelve o'clock; the tonal centre sits at 0.
    const theta = (2 * Math.PI * j) / rays;
    let ksum = 0;
    for (let pc = 0; pc < 12; pc++) {
      const k = Math.exp(kappa * (Math.cos(theta - (fifthsAngle(pc) - keyAngle)) - 1));
      kernel[pc] = k; ksum += k;
    }
    let base = 0;
    for (let pc = 0; pc < 12; pc++) { kernel[pc] /= ksum; base += kernel[pc] * average[pc]; }
    let acc = 0;
    const row = j * stride;
    for (let s = 0; s < slices; s++) {
      let v = 0;
      for (let pc = 0; pc < 12; pc++) v += kernel[pc] * chroma[s * 12 + pc];
      const layer = Math.exp(mean * base + detail * (v - base));
      acc += s === slices - 1 ? layer * last : layer;
      field[row + s + 1] = acc;
    }
    if (acc > max) max = acc;
  }
  for (let i = 0; i < field.length; i++) field[i] /= max;
  return { field, rays, stride, slices };
}

// OKLab -> linear sRGB -> sRGB (Bjorn Ottosson's matrices) with constant-L,
// constant-hue gamut projection so bright ridges never twist hue.
function oklabToLinearRgb(L, a, b, out) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  out[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  out[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  out[2] = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
}

const linTmp = new Float64Array(3);
function oklabToSrgb(L, a, b, out, o) {
  if (L <= 0) { out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; return; }
  if (L >= 1) { out[o] = 255; out[o + 1] = 255; out[o + 2] = 255; return; }
  oklabToLinearRgb(L, a, b, linTmp);
  let r = linTmp[0], g = linTmp[1], bl = linTmp[2];
  if (r < 0 || r > 1 || g < 0 || g > 1 || bl < 0 || bl > 1) {
    let lo = 0, hi = 1;
    for (let it = 0; it < 8; it++) {
      const mid = 0.5 * (lo + hi);
      oklabToLinearRgb(L, a * mid, b * mid, linTmp);
      if (linTmp[0] >= 0 && linTmp[0] <= 1 && linTmp[1] >= 0 && linTmp[1] <= 1 && linTmp[2] >= 0 && linTmp[2] <= 1) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    oklabToLinearRgb(L, a * lo, b * lo, linTmp);
    r = linTmp[0]; g = linTmp[1]; bl = linTmp[2];
  }
  out[o] = encode(r); out[o + 1] = encode(g); out[o + 2] = encode(bl);
}

function encode(x) {
  const c = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
}

/**
 * Per-slice colour in OKLab. Tilt and curve -- the first two cepstral
 * coefficients of the recording's spectrum -- map linearly onto the a/b
 * colour plane; loudness relative to the song's own average maps to
 * lightness. Linear into a perceptually uniform space means equal changes in
 * tone are equal changes in colour.
 */
export function sliceColours(desc, cal = TONE_CAL) {
  const { slices, tone } = desc;
  const lab = new Float32Array(slices * 3);
  for (let s = 0; s < slices; s++) {
    let a = (tone[s * 3] - cal.tilt0) / cal.tiltSpan;
    let b = (tone[s * 3 + 1] - cal.curve0) / cal.curveSpan;
    const rad = Math.hypot(a, b);
    const k = rad > 0 ? Math.tanh(rad) / rad : 1;
    const level = tone[s * 3 + 2];
    const x = Math.min(1, Math.max(0, (level + 50) / 25));
    const audible = x * x * (3 - 2 * x);
    a *= k * CHROMA_MAX * audible; b *= k * CHROMA_MAX * audible;
    const L = 0.72 + 0.4 * Math.tanh(level / 24);
    lab[s * 3] = L; lab[s * 3 + 1] = a; lab[s * 3 + 2] = b;
  }
  const out = new Float32Array(lab.length);
  const taps = [1, 4, 6, 4, 1];
  for (let s = 0; s < slices; s++) {
    for (let c = 0; c < 3; c++) {
      let v = 0;
      for (let t = -2; t <= 2; t++) v += taps[t + 2] * lab[Math.min(slices - 1, Math.max(0, s + t)) * 3 + c];
      out[s * 3 + c] = v / 16;
    }
  }
  return out;
}

/**
 * Render a descriptor to RGBA pixels (transparent outside the print).
 * @returns {{width:number,height:number,data:Uint8ClampedArray}}
 */
export function render(desc, size = 768, { ridges = true } = {}) {
  const data = new Uint8ClampedArray(size * size * 4);
  const { field, rays, stride, slices } = growthField(desc);
  const lab = sliceColours(desc);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let j = 0; j < rays; j++) {
    const theta = (2 * Math.PI * j) / rays, rim = field[j * stride + slices];
    const px = rim * Math.sin(theta), py = -rim * Math.cos(theta);
    if (px < minX) minX = px; if (px > maxX) maxX = px;
    if (py < minY) minY = py; if (py > maxY) maxY = py;
  }
  const radius = (size * 0.47) / (0.5 * Math.max(maxX - minX, maxY - minY));
  const centreX = (size - 1) / 2 - 0.5 * (minX + maxX) * radius;
  const centreY = (size - 1) / 2 - 0.5 * (minY + maxY) * radius;
  const ridgeSlices = RIDGE_SECONDS / desc.sliceSeconds;
  const last = desc.lastFraction ?? 1;
  const maxR = 1 + 2 / Math.max(radius, 1);
  const raysPerRad = rays / (2 * Math.PI);
  const rgb = new Float64Array(3);

  const locate = (row, r) => {
    const end = field[row + slices];
    if (r >= end) return slices;
    let lo = 0, hi = slices;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (field[row + mid] <= r) lo = mid; else hi = mid;
    }
    return lo + (r - field[row + lo]) / (field[row + hi] - field[row + lo] + 1e-12);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - centreX, dy = y - centreY;
      const r = Math.hypot(dx, dy) / radius;
      if (r > maxR) continue;
      let ang = Math.atan2(dx, -dy);
      if (ang < 0) ang += 2 * Math.PI;
      const jf = ang * raysPerRad;
      const j0 = Math.floor(jf) % rays, j1 = (j0 + 1) % rays, jw = jf - Math.floor(jf);

      // Perpendicular signed distance to the outer contour for clean AA on steep lobes.
      const rim0 = field[j0 * stride + slices];
      const rim1 = field[j1 * stride + slices];
      const rRim = (1 - jw) * rim0 + jw * rim1;
      const drdTheta = (rim1 - rim0) * raysPerRad;
      const invGrad = rRim > 1e-9 ? rRim / Math.hypot(rRim, drdTheta) : 1;
      const alpha = Math.min(1, Math.max(0, (rRim - r) * radius * invGrad + 0.5));
      if (alpha <= 0) continue;

      const u = (1 - jw) * locate(j0 * stride, r) + jw * locate(j1 * stride, r);
      const s = Math.min(slices - 1, Math.max(0, Math.floor(u)));
      const thick = ((1 - jw) * (field[j0 * stride + s + 1] - field[j0 * stride + s])
        + jw * (field[j1 * stride + s + 1] - field[j1 * stride + s])) * radius;

      // Colour: blend between slice centres.
      const cf = Math.min(slices - 1, Math.max(0, u - 0.5));
      const c0 = Math.floor(cf), c1 = Math.min(slices - 1, c0 + 1), cw = cf - c0;
      let L = (1 - cw) * lab[c0 * 3] + cw * lab[c1 * 3];
      const a = (1 - cw) * lab[c0 * 3 + 1] + cw * lab[c1 * 3 + 1];
      const b = (1 - cw) * lab[c0 * 3 + 2] + cw * lab[c1 * 3 + 2];

      if (ridges) {
        const tail = u > slices - 1;
        const periodPx = (tail ? thick / last : thick) * ridgeSlices;
        const lod = Math.max(0, Math.log2(RIDGE_MIN_PX / Math.max(periodPx, 1e-6)));
        const n = Math.floor(lod), f = lod - n;
        const time = tail ? slices - 1 + (u - (slices - 1)) * last : u;
        const phase = (2 * Math.PI * time) / ridgeSlices;
        const wave = (1 - f) * Math.cos(phase / 2 ** n) + f * Math.cos(phase / 2 ** (n + 1));
        L += 0.1 * wave;
      }
      const o = (y * size + x) * 4;
      oklabToSrgb(L, a, b, rgb, 0);
      data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2];
      data[o + 3] = 255 * alpha;
    }
  }
  return { width: size, height: size, data };
}