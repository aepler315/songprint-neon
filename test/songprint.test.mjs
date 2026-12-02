// The three properties the method is built for, checked on synthesised songs
// where the ground truth is known exactly: which audio is the same recording,
// which is another recording of the same chart, and which is another song.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';
import { render } from '../src/render.js';
import { structureDistance, flavourDistance } from '../src/compare.js';
import { synthSong, CHARTS, TAKES } from '../src/synth.js';
import { resample } from '../src/dsp.js';

const RATE = 22050;
const audio = {
  lanternStudio: synthSong(CHARTS.lantern, TAKES.studio, RATE),
  lanternLive: synthSong(CHARTS.lantern, TAKES.live, RATE),
  harbourStudio: synthSong(CHARTS.harbour, TAKES.studio, RATE),
};
const print = Object.fromEntries(Object.entries(audio).map(([k, v]) => [k, analyze([v], RATE)]));

test('the same audio always gives the same print, to the byte', () => {
  const again = analyze([audio.lanternStudio], RATE);
  assert.deepEqual(again.chroma, print.lanternStudio.chroma);
  assert.deepEqual(again.tone, print.lanternStudio.tone);
  assert.deepEqual(render(again, 128).data, render(print.lanternStudio, 128).data);
});

test('volume does not change the print', () => {
  const quiet = analyze([audio.lanternStudio.map((v) => v * 0.2)], RATE);
  assert.ok(structureDistance(quiet, print.lanternStudio) < 1e-4);
  assert.ok(flavourDistance(quiet, print.lanternStudio) < 1e-3);
});

test('sample rate does not change the print', () => {
  const up = analyze([resample(audio.lanternStudio, RATE, 48000)], 48000);
  assert.ok(structureDistance(up, print.lanternStudio) < 1e-3);
  assert.ok(flavourDistance(up, print.lanternStudio) < 5e-3);
});

test('lead-in silence, long padding, and DC offset do not change the print', () => {
  const pad = RATE * 30 + 7777;
  const padded = new Float32Array(audio.lanternStudio.length + pad);
  padded.fill(0.03); // constant DC offset across silence and signal
  for (let i = 0; i < audio.lanternStudio.length; i++) padded[pad + i] += audio.lanternStudio[i];
  const d = analyze([padded], RATE);
  assert.ok(structureDistance(d, print.lanternStudio) < 1e-3);
  assert.ok(flavourDistance(d, print.lanternStudio) < 5e-3);
});

test('out-of-phase stereo does not cancel out', () => {
  const inv = audio.lanternStudio.map((v) => -v);
  const d = analyze([audio.lanternStudio, inv], RATE);
  assert.ok(d !== null);
  assert.ok(structureDistance(d, print.lanternStudio) < 1e-4);
  assert.ok(flavourDistance(d, print.lanternStudio) < 1e-3);
});

test('a small change in the audio is a small change in the print (no hashing)', () => {
  let state = 12345;
  const nudged = audio.lanternStudio.map((v) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return v + 1e-4 * (state / 0x80000000 - 1);
  });
  const d = analyze([nudged], RATE);
  assert.ok(structureDistance(d, print.lanternStudio) < 1e-3);
  assert.ok(flavourDistance(d, print.lanternStudio) < 5e-3);
});

test('transposing a song turns the tonal centre and leaves the geometry alone', () => {
  const up = analyze([synthSong(CHARTS.lantern, { ...TAKES.studio, transpose: 3 }, RATE)], RATE);
  assert.ok(structureDistance(up, print.lanternStudio) < 0.05);
  let turn = up.keyAngle - print.lanternStudio.keyAngle;
  turn = ((turn / (2 * Math.PI)) % 1 + 1) % 1;
  assert.ok(Math.abs(turn - 9 / 12) < 0.02, `turned ${turn}`);
});

test('another recording of the same song: same structure, different flavour', () => {
  const sameSong = structureDistance(print.lanternStudio, print.lanternLive);
  const otherSong = structureDistance(print.lanternStudio, print.harbourStudio);
  assert.ok(sameSong < 0.25, `same song ${sameSong}`);
  assert.ok(otherSong > 3 * sameSong, `other song ${otherSong} vs same song ${sameSong}`);
  assert.ok(flavourDistance(print.lanternStudio, print.lanternLive) > 0.04);
  assert.ok(Math.abs(print.lanternLive.tuningCents - 18) < 6, `tuning ${print.lanternLive.tuningCents}`);
});

test('added intro aligns with the original chart better than another song', () => {
  const extended = {
    ...CHARTS.lantern,
    form: ['bridge', ...CHARTS.lantern.form],
  };
  const withIntro = analyze([synthSong(extended, TAKES.studio, RATE)], RATE);
  const toSelf = structureDistance(withIntro, print.lanternStudio);
  const toOther = structureDistance(withIntro, print.harbourStudio);
  assert.ok(toSelf < 0.15, `with intro ${toSelf}`);
  assert.ok(toOther > 2 * toSelf, `other ${toOther} vs self ${toSelf}`);
});

test('each print is closest to the other recording of its own song', () => {
  const all = { ...print, harbourLive: analyze([synthSong(CHARTS.harbour, TAKES.live, RATE)], RATE) };
  const partner = { lanternStudio: 'lanternLive', lanternLive: 'lanternStudio', harbourStudio: 'harbourLive', harbourLive: 'harbourStudio' };
  for (const name of Object.keys(all)) {
    const nearest = Object.keys(all).filter((k) => k !== name)
      .sort((a, b) => structureDistance(all[name], all[a]) - structureDistance(all[name], all[b]))[0];
    assert.equal(nearest, partner[name]);
  }
  const sameSong = structureDistance(all.harbourStudio, all.harbourLive);
  assert.ok(structureDistance(all.lanternStudio, all.harbourStudio) > 4 * sameSong);
});

test('silence has no print', () => {
  assert.equal(analyze([new Float32Array(RATE * 20)], RATE), null);
});