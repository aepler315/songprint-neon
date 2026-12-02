import test from 'node:test';
import assert from 'node:assert/strict';
import { structureSignatureDistance } from '../src/compare.js';
import { analyze, RATE } from '../src/analyze.js';
import { describeFile, decodeFile } from '../tools/lib.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { get } from 'node:http';

test('stable identical cosine rings have zero alignment distance', () => {
  const rim = Float32Array.from({length: 72}, (_, j) => Math.cos(2 * Math.PI * j / 72) / 6);
  const rings = new Float32Array(48 * 72);
  for (let i = 0; i < 48; i++) rings.set(rim, i * 72);
  const sig = {rings, rim, keyStrength: 1};
  assert.ok(structureSignatureDistance(sig, sig) < 1e-6);
});

test('constant DC has no print', () => {
  assert.equal(analyze([new Float32Array(RATE * 5).fill(0.03)], RATE), null);
});

test('anti-phase stereo CLI and cache match direct analysis', async () => {
  assert.equal(spawnSync('ffmpeg', ['-version']).status, 0, 'ffmpeg required');
  const dir = await mkdtemp(join(tmpdir(), 'songprint-'));
  try {
    const path = join(dir, 'stereo.wav');
    const n = RATE * 4;
    const wav = Buffer.alloc(44 + n * 4);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 4, 28);
    wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(n * 4, 40);
    for (let i = 0; i < n; i++) {
      const v = Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / RATE));
      wav.writeInt16LE(v, 44 + i * 4); wav.writeInt16LE(-v, 46 + i * 4);
    }
    await writeFile(path, wav);
    const decoded = await decodeFile(path);
    const direct = analyze(decoded.channels, decoded.sampleRate);
    assert.ok(direct);
    const cacheDir = join(dir, 'cache');
    assert.deepEqual(await describeFile(path), direct);
    await mkdir(cacheDir);
    const legacyKey = createHash('sha1').update(path).digest('hex').slice(0, 16);
    await writeFile(join(cacheDir, legacyKey + '.f32'), Buffer.alloc(n * 4));
    await writeFile(join(cacheDir, legacyKey + '.json'), JSON.stringify({path, width: 1}));
    assert.deepEqual(await describeFile(path, {cacheDir}), direct);
    assert.deepEqual(await describeFile(path, {cacheDir}), direct);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('malformed URL returns 400 and server survives', {timeout: 10000}, async () => {
  const child = spawn(process.execPath, ['tools/serve.mjs'], {
    env: {...process.env, PORT: '0'}, stdio: ['ignore', 'pipe', 'pipe']
  });
  // The server reports its bound port, including when PORT=0.
  try {
    const [chunk] = await once(child.stdout, 'data');
    const port = Number(chunk.toString().match(/localhost:(\d+)/)?.[1]);
    assert.ok(port > 0);
    const request = path => new Promise((resolve, reject) => {
      get({hostname: '127.0.0.1', port, path}, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.equal(await request('/%ZZ'), 400);
    assert.equal(await request('/'), 200);
  } finally { child.kill(); }
});

test('alignment is symmetric and bounded for varying rings', () => {
  const make = phase => {
    const rings = new Float32Array(48 * 72);
    for (let i = 0; i < 48; i++) {
      for (let j = 0; j < 72; j++) {
        rings[i * 72 + j] = Math.cos(2 * Math.PI * j / 72 + phase * Math.sin(i / 8)) / 6;
      }
    }
    return {rings, rim: rings.slice(-72), keyStrength: 0.7};
  };
  const a = make(1), b = make(2);
  const ab = structureSignatureDistance(a, b);
  const ba = structureSignatureDistance(b, a);
  assert.ok(ab >= 0 && ab <= 2);
  assert.ok(Math.abs(ab - ba) < 1e-6);
});
