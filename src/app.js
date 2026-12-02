import { buildSignature, structureSignatureDistance, flavourSignatureDistance } from './compare.js';
import { synthSong, CHARTS, TAKES } from './synth.js';

const SIZE = 640;
const POOL_SIZE = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2));
const gallery = document.getElementById('gallery');
const status = document.getElementById('status');
const picker = document.getElementById('picker');
const decodeCtx = new OfflineAudioContext(2, 1, 44100);
const prints = new Map();
const waiting = new Map();
let nextId = 1, reference = null, busy = 0, nextWorker = 0;

const workers = Array.from({ length: POOL_SIZE }, () => {
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  w.onmessage = ({ data }) => {
    const done = waiting.get(data.id);
    waiting.delete(data.id);
    done?.(data);
  };
  return w;
});

const analyse = (id, channels, sampleRate) => new Promise((resolve) => {
  waiting.set(id, resolve);
  const w = workers[nextWorker++ % workers.length];
  w.postMessage({ id, channels, sampleRate, size: SIZE }, channels.map((c) => c.buffer));
});

function setBusy(delta) {
  busy += delta;
  status.textContent = busy > 0 ? `Working on ${busy} file${busy === 1 ? '' : 's'}…` : '';
}

function card(name) {
  const el = document.createElement('article');
  el.className = 'card pending';
  el.innerHTML = `
    <div class="frame"><canvas width="${SIZE}" height="${SIZE}"></canvas><p class="note">Decoding…</p></div>
    <h2></h2>
    <p class="meta"></p>
    <p class="versus"></p>
    <div class="actions"><button class="ref" disabled>Compare others to this</button><a class="save" hidden>Save PNG</a><button class="remove">Remove</button></div>`;
  el.querySelector('h2').textContent = name;
  gallery.prepend(el);
  return el;
}

function describeShape(d) {
  if (d < 0.003) return 'identical shape';
  if (d < 0.06) return 'nearly the same shape';
  if (d < 0.15) return 'similar shape';
  return 'different shape';
}

function describeFlavour(d) {
  if (d < 0.02) return 'same colour';
  if (d < 0.05) return 'slightly different colour';
  if (d < 0.1) return 'clearly different colour';
  return 'very different colour';
}

function refreshComparisons() {
  const ref = prints.get(reference);
  for (const [id, p] of prints) {
    p.el.classList.toggle('reference', id === reference);
    p.el.querySelector('.ref').textContent = id === reference ? 'Stop comparing' : 'Compare others to this';
    const line = p.el.querySelector('.versus');
    if (!ref || id === reference) { line.textContent = id === reference ? 'Reference print' : ''; continue; }
    const shape = structureSignatureDistance(ref.sig.shape, p.sig.shape);
    const colour = flavourSignatureDistance(ref.sig.colour, p.sig.colour);
    line.textContent = `${describeShape(shape)} (${shape.toFixed(3)}), ${describeFlavour(colour)} (${colour.toFixed(3)})`;
  }
}

async function addAudio(name, arrayBuffer) {
  const id = nextId++;
  const el = card(name);
  const note = el.querySelector('.note');
  let blobUrl = null;
  let removed = false;

  el.querySelector('.remove').addEventListener('click', () => {
    removed = true;
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    prints.delete(id);
    if (reference === id) reference = null;
    el.remove();
    refreshComparisons();
  });

  setBusy(1);
  try {
    const buffer = await decodeCtx.decodeAudioData(arrayBuffer);
    if (removed) return;
    const channels = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, c) => new Float32Array(buffer.getChannelData(c)));
    note.textContent = 'Measuring…';
    const result = await analyse(id, channels, buffer.sampleRate);
    if (removed) return;
    if (result.error) throw new Error(result.error);
    const canvas = el.querySelector('canvas');
    canvas.getContext('2d').putImageData(new ImageData(result.image.data, SIZE, SIZE), 0, 0);
    const d = result.desc;
    const mins = Math.floor(d.durationSeconds / 60), secs = Math.floor(d.durationSeconds % 60);
    const cents = Math.round(d.tuningCents);
    el.querySelector('.meta').textContent = `${mins}:${String(secs).padStart(2, '0')}, ${d.slices} layers, tuning ${cents > 0 ? '+' : ''}${cents} cents`;
    el.classList.remove('pending');
    note.remove();
    const refButton = el.querySelector('.ref');
    refButton.disabled = false;
    refButton.addEventListener('click', () => { reference = reference === id ? null : id; refreshComparisons(); });
    const save = el.querySelector('.save');
    canvas.toBlob((blob) => {
      if (removed || !blob) return;
      blobUrl = URL.createObjectURL(blob);
      save.href = blobUrl;
      save.download = `${name.replace(/\.[^.]+$/, '')}.songprint.png`;
      save.hidden = false;
    });
    prints.set(id, { el, desc: d, sig: buildSignature(d), name });
    refreshComparisons();
  } catch (error) {
    if (removed) return;
    el.classList.add('failed');
    note.textContent = /decode|Unable/i.test(String(error)) ? 'This browser could not decode that file.' : String(error.message || error);
  } finally {
    setBusy(-1);
  }
}

async function addFiles(files) {
  const queue = files.filter((f) => /^audio\//.test(f.type) || /\.(flac|mp3|m4a|ogg|opus|wav|aac)$/i.test(f.name));
  let idx = 0;
  const runNext = async () => {
    while (idx < queue.length) {
      const file = queue[idx++];
      await addAudio(file.name, await file.arrayBuffer());
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL_SIZE, queue.length) }, runNext));
}

/** 16-bit mono WAV, so the built-in example goes through exactly the same
 *  decode path as a dropped file. */
function wav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const text = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, samples.length * 2, true);
  let peak = 1e-9;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.round((samples[i] / peak) * 30000), true);
  return buf;
}

async function loadExample() {
  const rate = 32000;
  const set = [
    ['Ember, studio take (a different song)', CHARTS.ember, TAKES.studio],
    ['Lantern, live take (down a semitone, 6% faster, room noise)', CHARTS.lantern, TAKES.live],
    ['Lantern, studio take', CHARTS.lantern, TAKES.studio],
  ];
  await Promise.all(set.map(([name, chart, take]) => addAudio(name, wav(synthSong(chart, take, rate), rate))));
}

document.getElementById('choose').addEventListener('click', () => picker.click());
picker.addEventListener('change', () => { addFiles([...picker.files]); picker.value = ''; });
document.getElementById('example').addEventListener('click', loadExample);
addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  addFiles([...e.dataTransfer.files]);
});