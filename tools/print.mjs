// Print one or more audio files.
//
//   node tools/print.mjs [--size 1024] [--out dir] <audio file>...
//
// Writes <name>.songprint.png next to each file (or into --out), and when
// more than one file is given, prints how far apart they are.
import { writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { describeFile, encodePng } from './lib.mjs';
import { render } from '../src/render.js';
import { structureDistance, flavourDistance } from '../src/compare.js';

const args = process.argv.slice(2);
const take = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const size = parseInt(take('size', '1024'), 10);
const outDir = take('out', null);
const cacheDir = take('cache', null);
if (!args.length) {
  console.error('usage: node tools/print.mjs [--size 1024] [--out dir] <audio file>...');
  process.exit(1);
}
if (outDir) mkdirSync(outDir, { recursive: true });

const prints = [];
for (const path of args) {
  const desc = await describeFile(path, { cacheDir });
  if (!desc) { console.warn(`nothing to measure in ${path}`); continue; }
  const name = basename(path, extname(path));
  const out = join(outDir || dirname(path), `${name}.songprint.png`);
  writeFileSync(out, encodePng(render(desc, size)));
  prints.push({ name, desc });
  console.log(`${out}\n  ${desc.durationSeconds.toFixed(1)} s, tuning ${desc.tuningCents.toFixed(0)} cents, tonal centre ${(desc.keyAngle * 180 / Math.PI).toFixed(0)} deg (strength ${desc.keyStrength.toFixed(2)}), stereo width ${desc.stereoWidth.toFixed(2)}`);
}
for (let i = 0; i < prints.length; i++) {
  for (let j = i + 1; j < prints.length; j++) {
    console.log(`${prints[i].name}  <->  ${prints[j].name}\n  structure ${structureDistance(prints[i].desc, prints[j].desc).toFixed(3)}   flavour ${flavourDistance(prints[i].desc, prints[j].desc).toFixed(3)}`);
  }
}
