// A small deterministic synthesiser, for tests and for the page's built-in
// example. It renders a written chord chart as audio, and can render the same
// chart as a different "recording": other instrument tone, key, tuning,
// tempo, and a bed of room noise. That is the experiment the method exists
// for -- one composition, two recordings -- with nothing left to chance.

const NOTE = { C: 0, 'C#': 1, D: 2, Eb: 3, E: 4, F: 5, 'F#': 6, G: 7, Ab: 8, A: 9, Bb: 10, B: 11 };

/** "Am" -> pitch classes of the triad; "G" -> major. */
function triad(name) {
  const minor = name.endsWith('m');
  const root = NOTE[minor ? name.slice(0, -1) : name];
  return [root, root + (minor ? 3 : 4), root + 7];
}

/** Three charts. `lantern` and `harbour` are deliberately alike (four-chord
 *  songs in a plain diatonic key); `ember` has different harmony altogether. */
export const CHARTS = {
  lantern: {
    bpm: 96,
    form: ['verse', 'verse', 'chorus', 'verse', 'chorus', 'bridge', 'chorus', 'chorus'],
    sections: {
      verse: ['Am', 'F', 'C', 'G'],
      chorus: ['F', 'G', 'Am', 'Am', 'F', 'G', 'C', 'C'],
      bridge: ['Dm', 'Dm', 'E', 'E'],
    },
  },
  harbour: {
    bpm: 132,
    form: ['intro', 'verse', 'chorus', 'verse', 'chorus', 'chorus', 'outro'],
    sections: {
      intro: ['D', 'D', 'G', 'G'],
      verse: ['D', 'Bm', 'G', 'A', 'D', 'Bm', 'Em', 'A'],
      chorus: ['G', 'A', 'F#m', 'Bm', 'G', 'A', 'D', 'D'],
      outro: ['G', 'G', 'D', 'D'],
    },
  },
  ember: {
    bpm: 74,
    form: ['intro', 'verse', 'verse', 'chorus', 'verse', 'chorus', 'outro'],
    sections: {
      intro: ['E', 'E', 'G', 'G'],
      verse: ['E', 'G', 'A', 'C'],
      chorus: ['A', 'C', 'D', 'F', 'A', 'C', 'E', 'E'],
      outro: ['G', 'A', 'E', 'E'],
    },
  },
};

/** Recording styles: how a chart is played and captured. */
export const TAKES = {
  studio: { harmonics: 6, rolloff: 1.6, attack: 0.02, noise: 0, transpose: 0, cents: 0, tempo: 1, leadIn: 0 },
  live: { harmonics: 12, rolloff: 0.8, attack: 0.004, noise: 0.05, transpose: -1, cents: 18, tempo: 1.06, leadIn: 2.5 },
};

/**
 * @returns {Float32Array} mono audio at `sampleRate`
 */
export function synthSong(chart, take = TAKES.studio, sampleRate = 22050) {
  const beat = 60 / (chart.bpm * take.tempo);
  const chords = chart.form.flatMap((name) => chart.sections[name]);
  const bar = 4 * beat;
  const total = take.leadIn + chords.length * bar + 1.5;
  const out = new Float32Array(Math.ceil(total * sampleRate));
  const shift = take.transpose + take.cents / 100;
  const hz = (midi) => 440 * Math.pow(2, (midi + shift - 69) / 12);

  const voice = (midi, start, length, gain) => {
    const f0 = hz(midi);
    const i0 = Math.floor(start * sampleRate);
    const n = Math.floor(length * sampleRate);
    for (let h = 1; h <= take.harmonics; h++) {
      const f = f0 * h;
      if (f > 0.45 * sampleRate) break;
      const amp = gain / Math.pow(h, take.rolloff);
      const w = (2 * Math.PI * f) / sampleRate;
      for (let i = 0; i < n && i0 + i < out.length; i++) {
        const t = i / sampleRate;
        const env = Math.min(1, t / take.attack) * Math.exp(-2.2 * t / length);
        out[i0 + i] += amp * env * Math.sin(w * i);
      }
    }
  };

  chords.forEach((name, index) => {
    const start = take.leadIn + index * bar;
    const pcs = triad(name);
    voice(36 + (pcs[0] % 12), start, bar, 0.5);                       // bass
    for (const pc of pcs) voice(60 + (pc % 12), start, bar, 0.22);    // chord
    for (let b = 0; b < 4; b++) {                                     // arpeggio
      voice(72 + (pcs[(index + b) % 3] % 12), start + b * beat, beat, 0.18);
    }
  });

  if (take.noise > 0) {
    // Linear congruential generator: fixed sequence, so the "audience" is the
    // same every time and tests are repeatable.
    let state = 0x2545f491;
    let low = 0;
    for (let i = 0; i < out.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const white = state / 0x80000000 - 1;
      low += 0.2 * (white - low);                                      // dull the hiss
      out[i] += take.noise * (0.6 * white + 2.4 * low);
    }
  }
  return out;
}
