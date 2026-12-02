// Score the method against a folder of real music.
//
//   node tools/eval.mjs --cache <dir> --out <dir> [--lifter N] [--quiet] <music dir>...
//
// Files are grouped into songs by title (track numbers and parentheticals such
// as "(live in Ventura)" or "(demo)" stripped), so any library that holds more
// than one recording of a song is a test set. The questions asked:
//
//   1. For each recording that has another version, is that other version its
//      nearest neighbour by STRUCTURE, among every recording in the set?
//   2. How far apart are versions of one song in FLAVOUR, compared with their
//      distance in structure?
import { Worker } from 'node:worker_threads';
import { readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename, extname, dirname } from 'node:path';
import { availableParallelism } from 'node:os';
import { buildSignature, structureSignatureDistance, flavourSignatureDistance } from '../src/compare.js';
import { render, GEOMETRY } from '../src/render.js';
import { encodePng, contactSheet } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const cacheDir = opt('cache', null);
const outDir = opt('out', null);
const lifter = opt('lifter', null);
const sheetCell = parseInt(opt('cell', '256'), 10);
const opts = lifter != null ? { lifter: parseInt(lifter, 10) } : {};
for (const k of ['mean', 'detail', 'kappa']) { const v = opt(k, null); if (v != null) GEOMETRY[k] = parseFloat(v); }
const quiet = flag('quiet');
const AUDIO = new Set(['.flac', '.mp3', '.m4a', '.ogg', '.opus', '.wav']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (AUDIO.has(extname(name).toLowerCase())) out.push(p);
  }
  return out;
}

function identify(path) {
  const name = basename(path, extname(path)).replace(/^\d+[\s.\-]+/, '');
  const tags = [...name.matchAll(/[([]([^)\]]*)[)\]]/g)].map((m) => m[1].toLowerCase());
  const song = name.replace(/[([][^)\]]*[)\]]/g, '').toLowerCase().replace(/^intro\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
  const album = basename(dirname(path));
  const live = /[\\/]live[\\/]/i.test(path) ? [`live: ${album.toLowerCase()}`] : [];
  const kind = [...tags.filter((t) => t !== 'live'), ...live].join(', ') || 'studio';
  return { path, song, kind, label: `${song} [${kind}]` };
}

const items = args.flatMap((d) => walk(d)).map(identify);
console.log(`${items.length} recordings`);

const pool = Math.max(1, Math.min(12, availableParallelism() - 2));
if (items.length) {
  await new Promise((resolve, reject) => {
    let next = 0, done = 0;
    const pump = (worker) => {
      if (next >= items.length) { worker.terminate(); return; }
      const id = next++;
      worker.postMessage({ id, path: items[id].path, cacheDir, opts });
    };
    for (let w = 0; w < pool; w++) {
      const worker = new Worker(new URL('./worker.mjs', import.meta.url));
      worker.on('message', ({ id, desc, error }) => {
        if (error) console.warn(`  failed: ${items[id].path}: ${error}`);
        items[id].desc = desc || null;
        if (++done === items.length) resolve();
        pump(worker);
      });
      worker.on('error', reject);
      pump(worker);
    }
  });
}
const recs = items.filter((it) => it.desc);

// Precompute signatures once instead of O(n^2) times.
const n = recs.length;
const sigs = recs.map((r) => buildSignature(r.desc));
const S = Array.from({ length: n }, () => new Float32Array(n));
const F = Array.from({ length: n }, () => new Float32Array(n));
for (let i = 0; i < n; i++) {
  for (let j = i + 1; j < n; j++) {
    S[i][j] = S[j][i] = structureSignatureDistance(sigs[i].shape, sigs[j].shape);
    F[i][j] = F[j][i] = flavourSignatureDistance(sigs[i].colour, sigs[j].colour);
  }
}

const same = [], diff = [], sameF = [], diffF = [];
for (let i = 0; i < n; i++) {
  for (let j = i + 1; j < n; j++) {
    (recs[i].song === recs[j].song ? same : diff).push(S[i][j]);
    (recs[i].song === recs[j].song ? sameF : diffF).push(F[i][j]);
  }
}
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const fmt = (v) => v.toFixed(3);
const summary = (name, arr) => console.log(`  ${name.padEnd(34)} n=${String(arr.length).padStart(5)}  p10 ${fmt(pct(arr, 0.1))}  median ${fmt(pct(arr, 0.5))}  p90 ${fmt(pct(arr, 0.9))}`);

console.log('\nSTRUCTURE distance (0 = same geometry, 1 = unrelated)');
summary('same song, different recording', same);
summary('different songs', diff);
let wins = 0;
const sortedDiff = [...diff].sort((a, b) => a - b);
for (const s of same) {
  let lo = 0, hi = sortedDiff.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sortedDiff[mid] < s) lo = mid + 1; else hi = mid; }
  wins += sortedDiff.length - lo;
}
console.log(`  separation (AUC)                   ${fmt(wins / (same.length * diff.length || 1))}`);

console.log('\nFLAVOUR distance (mean OKLab difference; ~0.02 is just visible)');
summary('same song, different recording', sameF);
summary('different songs', diffF);

let queries = 0, top1 = 0, mrr = 0;
const lines = [];
for (let i = 0; i < n; i++) {
  if (!recs.some((r, j) => j !== i && r.song === recs[i].song)) continue;
  const order = [...Array(n).keys()].filter((j) => j !== i).sort((a, b) => S[i][a] - S[i][b]);
  const rank = order.findIndex((j) => recs[j].song === recs[i].song) + 1;
  queries++; if (rank === 1) top1++; mrr += 1 / rank;
  const best = order[0];
  lines.push(`  ${rank === 1 ? 'ok ' : `#${String(rank).padEnd(2)}`} ${recs[i].label.padEnd(58)} nearest: ${recs[best].label} (${fmt(S[i][best])})`);
}
console.log(`\nRETRIEVAL by structure: ${top1}/${queries} recordings have another version of the same song as nearest neighbour (of ${n - 1} candidates); MRR ${fmt(mrr / (queries || 1))}`);
if (!quiet) console.log(lines.join('\n'));

const tilt = [], curve = [];
for (const r of recs) for (let s = 0; s < r.desc.slices; s++) { tilt.push(r.desc.tone[s * 3]); curve.push(r.desc.tone[s * 3 + 1]); }
console.log(`\nTONE  tilt p5/p50/p95 ${fmt(pct(tilt, 0.05))} ${fmt(pct(tilt, 0.5))} ${fmt(pct(tilt, 0.95))}   curve p5/p50/p95 ${fmt(pct(curve, 0.05))} ${fmt(pct(curve, 0.5))} ${fmt(pct(curve, 0.95))}`);

const impostors = [];
for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (recs[i].song !== recs[j].song) impostors.push([S[i][j], i, j]);
impostors.sort((a, b) => a[0] - b[0]);
console.log('\nCLOSEST DIFFERENT SONGS');
for (const [d, i, j] of impostors.slice(0, 6)) console.log(`  ${fmt(d)}  ${recs[i].label}  <->  ${recs[j].label}   (flavour ${fmt(F[i][j])})`);

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  const pairs = impostors.slice(0, 6).map(([, i, j]) => [render(recs[i].desc, sheetCell), render(recs[j].desc, sheetCell)]);
  writeFileSync(join(outDir, 'closest-different-songs.png'), encodePng(contactSheet([pairs.slice(0, 3).flat(), pairs.slice(3).flat()], sheetCell)));
  const songs = [...new Set(recs.map((r) => r.song))].filter((s) => recs.filter((r) => r.song === s).length > 1);
  const rows = songs.map((s) => recs.filter((r) => r.song === s).sort((a, b) => (a.kind === 'studio' ? -1 : 0) - (b.kind === 'studio' ? -1 : 0)));
  const perSheet = 6;
  for (let p = 0; p * perSheet < rows.length; p++) {
    const part = rows.slice(p * perSheet, (p + 1) * perSheet);
    const sheet = contactSheet(part.map((row) => row.map((r) => render(r.desc, sheetCell))), sheetCell);
    writeFileSync(join(outDir, `sheet-${p + 1}.png`), encodePng(sheet));
    console.log(`\nsheet-${p + 1}.png rows:`);
    part.forEach((row) => console.log(`  ${row.map((r) => r.label).join('  |  ')}`));
  }
}