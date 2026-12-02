// Does the same recording keep the same print when its container changes?
//
//   node tools/robust.mjs --work <dir> <audio file>...
//
// Each file is re-delivered the ways a recording really gets re-delivered --
// lossy codecs, another sample rate, another volume, extra lead-in silence --
// and every variant is compared with the original, both as measurements and
// as rendered pixels.
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { describeFile } from './lib.mjs';
import { render, growthField } from '../src/render.js';
import { structureDistance, flavourDistance } from '../src/compare.js';

const args = process.argv.slice(2);
const wi = args.indexOf('--work');
const work = wi >= 0 ? args.splice(wi, 2)[1] : null;
if (!work || !args.length) { console.error('usage: node tools/robust.mjs --work <dir> <audio file>...'); process.exit(1); }
mkdirSync(work, { recursive: true });

const VARIANTS = [
  ['mp3 128k', 'mp3', ['-c:a', 'libmp3lame', '-b:a', '128k']],
  ['mp3 320k', 'mp3', ['-c:a', 'libmp3lame', '-b:a', '320k']],
  ['aac 128k', 'm4a', ['-c:a', 'aac', '-b:a', '128k']],
  ['opus 96k', 'opus', ['-c:a', 'libopus', '-b:a', '96k']],
  ['48 kHz', 'flac', ['-ar', '48000']],
  ['-9 dB', 'flac', ['-af', 'volume=-9dB']],
  ['+0.5 s lead-in', 'flac', ['-af', 'adelay=500:all=1']],
  ['mono', 'flac', ['-ac', '1']],
];

function pixelDiff(a, b) {
  let sum = 0, changed = 0;
  const n = a.data.length / 4;
  for (let i = 0; i < n; i++) {
    const d = Math.max(Math.abs(a.data[i * 4] - b.data[i * 4]), Math.abs(a.data[i * 4 + 1] - b.data[i * 4 + 1]),
      Math.abs(a.data[i * 4 + 2] - b.data[i * 4 + 2]), Math.abs(a.data[i * 4 + 3] - b.data[i * 4 + 3]));
    sum += d;
    if (d > 16) changed++;
  }
  return { mean: sum / n, changed: changed / n };
}

/** Colour and shape as the eye takes them in: both images averaged over
 *  8x8 blocks, which is coarser than a ridge, then compared. */
function coarseDiff(a, b, block = 8) {
  const n = a.width / block;
  let sum = 0, changed = 0;
  for (let by = 0; by < n; by++) {
    for (let bx = 0; bx < n; bx++) {
      let worstChannel = 0;
      for (let c = 0; c < 4; c++) {
        let va = 0, vb = 0;
        for (let y = 0; y < block; y++) {
          for (let x = 0; x < block; x++) {
            const i = ((by * block + y) * a.width + bx * block + x) * 4 + c;
            va += a.data[i]; vb += b.data[i];
          }
        }
        worstChannel = Math.max(worstChannel, Math.abs(va - vb) / (block * block));
      }
      sum += worstChannel;
      if (worstChannel > 8) changed++;
    }
  }
  return { mean: sum / (n * n), changed: changed / (n * n) };
}

/** Largest distance any ridge moves, in pixels of a 512 px print. */
function ridgeShift(a, b) {
  const fa = growthField(a, { rays: 180 }), fb = growthField(b, { rays: 180 });
  const n = Math.min(fa.slices, fb.slices);
  let max = 0;
  for (let j = 0; j < 180; j++) {
    for (let s = 1; s < n; s++) max = Math.max(max, Math.abs(fa.field[j * fa.stride + s] - fb.field[j * fb.stride + s]));
  }
  return max * 240;
}

const worst = { structure: 0, flavour: 0, mean: 0, changed: 0, shift: 0, coarse: 0 };
for (const path of args) {
  const name = basename(path, extname(path));
  const base = await describeFile(path);
  const again = await describeFile(path);
  const img = render(base, 512);
  const same = Buffer.compare(Buffer.from(render(again, 512).data.buffer), Buffer.from(img.data.buffer)) === 0;
  console.log(`\n${name}\n  analysed twice: ${same ? 'byte-identical image' : 'IMAGES DIFFER'}`);
  for (let v = 0; v < VARIANTS.length; v++) {
    const [label, ext, codec] = VARIANTS[v];
    const out = join(work, `${name.replace(/[^\w]+/g, '_')}.${v}.${ext}`);
    if (!existsSync(out)) {
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path, '-map', 'a:0', ...codec, out]);
      if (r.status !== 0) { console.log(`  ${label.padEnd(16)} (encode failed: ${String(r.stderr).slice(0, 80)})`); continue; }
    }
    const d = await describeFile(out);
    const other = render(d, 512);
    const s = structureDistance(base, d), f = flavourDistance(base, d), p = pixelDiff(img, other);
    const q = coarseDiff(img, other), shift = ridgeShift(base, d);
    worst.structure = Math.max(worst.structure, s); worst.flavour = Math.max(worst.flavour, f);
    worst.mean = Math.max(worst.mean, p.mean); worst.changed = Math.max(worst.changed, p.changed);
    worst.shift = Math.max(worst.shift, shift); worst.coarse = Math.max(worst.coarse, q.changed);
    console.log(`  ${label.padEnd(16)} structure ${s.toFixed(4)}  flavour ${f.toFixed(4)}  ridge shift ${shift.toFixed(2)} px  per-pixel ${(100 * p.changed).toFixed(1)}% changed  8px blocks ${(100 * q.changed).toFixed(1)}% changed (mean ${q.mean.toFixed(2)}/255)`);
  }
}
console.log(`\nWORST CASE  structure ${worst.structure.toFixed(4)}  flavour ${worst.flavour.toFixed(4)}  ridge shift ${worst.shift.toFixed(2)} px (of 512)  per-pixel ${(100 * worst.changed).toFixed(1)}%  8px blocks ${(100 * worst.coarse).toFixed(1)}%`);
