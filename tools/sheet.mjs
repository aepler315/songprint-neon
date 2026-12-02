// Lay several prints out side by side.
//
//   node tools/sheet.mjs --out sheet.png [--cell 320] a.flac b.flac / c.flac d.flac
//
// A lone "/" starts a new row, so each row can hold the recordings of one song.
import { writeFileSync } from 'node:fs';
import { describeFile, encodePng, contactSheet } from './lib.mjs';
import { render } from '../src/render.js';

const args = process.argv.slice(2);
const take = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : args.splice(i, 2)[1];
};
const out = take('out', 'sheet.png');
const cell = parseInt(take('cell', '320'), 10);
const cacheDir = take('cache', null);

const rows = [[]];
for (const arg of args) {
  if (arg === '/') { rows.push([]); continue; }
  const desc = await describeFile(arg, { cacheDir });
  rows[rows.length - 1].push(desc ? render(desc, cell) : null);
}
writeFileSync(out, encodePng(contactSheet(rows.filter((r) => r.length), cell)));
console.log(out);
