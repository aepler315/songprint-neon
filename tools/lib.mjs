// Node-side helpers: decoding through ffmpeg, PNG output, descriptor caching.
// None of this is part of the method; the browser uses decodeAudioData and a
// canvas instead.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepare, analyzeSignal } from '../src/analyze.js';

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`${cmd} exited ${code}: ${err.slice(0, 400)}`))));
  });
}

/** Decode any file ffmpeg understands to stereo float channels at its own rate. */
export async function decodeFile(path, ffmpegArgs = []) {
  const probe = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', path]);
  const sampleRate = parseInt(probe.toString().trim().split(/\s+/)[0], 10);
  const raw = await run('ffmpeg', ['-v', 'error', '-i', path, ...ffmpegArgs, '-map', 'a:0', '-ac', '2', '-f', 'f32le', '-']);
  const n = Math.floor(raw.length / 8);
  const left = new Float32Array(n), right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = raw.readFloatLE(i * 8);
    right[i] = raw.readFloatLE(i * 8 + 4);
  }
  const rateArg = ffmpegArgs.indexOf('-ar');
  return { channels: [left, right], sampleRate: rateArg >= 0 ? parseInt(ffmpegArgs[rateArg + 1], 10) : sampleRate };
}

/** Cache both prepared canonical-rate signals. The versioned key excludes
 * legacy mono-only caches, which cannot reconstruct stereo content. */
export async function describeFile(path, { cacheDir = null, opts = {} } = {}) {
  let signal, side, width;
  const key = createHash('sha1').update('mid-side-v1:').update(path).digest('hex').slice(0, 16);
  const sigPath = cacheDir && join(cacheDir, `${key}.f32`);
  const metaPath = cacheDir && join(cacheDir, `${key}.json`);
  const sidePath = cacheDir && join(cacheDir, `${key}.side.f32`);
  const readSignal = p => {
    const buf = readFileSync(p);
    const out = new Float32Array(buf.length / 4);
    Buffer.from(out.buffer).set(buf);
    return out;
  };
  if (sigPath && existsSync(sigPath) && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (meta.version === 1 && (!meta.hasSide || existsSync(sidePath))) {
        signal = readSignal(sigPath);
        side = meta.hasSide ? readSignal(sidePath) : null;
        width = meta.width;
        if (side && side.length !== signal.length) signal = null;
      }
    } catch { signal = null; }
  }
  if (!signal) {
    const { channels, sampleRate } = await decodeFile(path);
    const prepared = prepare(channels, sampleRate);
    if (!prepared) return null;
    ({ signal, side, width } = prepared);
    if (sigPath) {
      mkdirSync(cacheDir, { recursive: true });
      const save = (p, samples) => writeFileSync(p, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
      save(sigPath, signal);
      if (side) save(sidePath, side);
      writeFileSync(metaPath, JSON.stringify({ version: 1, path, width, hasSide: !!side }));
    }
  }
  return analyzeSignal(signal, width, { ...opts, side });
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** Minimal RGBA PNG encoder. */
export function encodePng({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Lay prints out on a dark sheet: `rows` is an array of arrays of images. */
export function contactSheet(rows, cell, { gap = 12, bg = [14, 15, 18] } = {}) {
  const cols = Math.max(...rows.map((r) => r.length));
  const width = gap + cols * (cell + gap), height = gap + rows.length * (cell + gap);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { data[i * 4] = bg[0]; data[i * 4 + 1] = bg[1]; data[i * 4 + 2] = bg[2]; data[i * 4 + 3] = 255; }
  rows.forEach((row, ry) => row.forEach((img, cx) => {
    if (!img) return;
    const ox = gap + cx * (cell + gap), oy = gap + ry * (cell + gap);
    for (let y = 0; y < cell; y++) {
      for (let x = 0; x < cell; x++) {
        const s = (y * cell + x) * 4, d = ((oy + y) * width + ox + x) * 4;
        const a = img.data[s + 3] / 255;
        for (let c = 0; c < 3; c++) data[d + c] = img.data[s + c] * a + bg[c] * (1 - a);
      }
    }
  }));
  return { width, height, data };
}
