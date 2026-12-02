# Songprint

A picture grown from a song's audio. Its **shape** comes from the composition, its **colour** from the recording.

- Different songs get different prints.
- The same recording always gets the same print, whatever file format it arrives in.
- Another recording of the same song (live, demo, remaster) keeps the shape and changes the colour.
- Nothing is authored per song: no palettes, templates, presets, seeds or hashes. One fixed rule is applied to every song.

![Each row is one song; each column a different recording of it](examples/same-song-different-recording.png)

Rows: *Unholy Confessions* (studio, live), *Trains* (studio, demo), *Second Heartbeat* (studio, alternate, live), *Blackest Eyes* (studio, demo).

## Run it

```bash
node tools/serve.mjs
```

Open http://localhost:8097 and drop audio files on the page, or press **Load built-in example**. Everything runs in the browser.

```bash
node tools/print.mjs --size 1024 "song.flac" "song (live).flac"
```

Writes a PNG per file and prints how far apart the files are. The command-line tools need `ffmpeg` on the path; the page does not. No packages to install.

## The method

The rule that shapes everything: **no hash and no random number, anywhere.** A hash turns nearly identical audio into unrelated output, which is the opposite of what a live version needs. Every pixel here is a continuous function of the samples, so a small change in the audio is a small change in the picture.

The audio is measured once per second, and each measurement is split by what it is invariant to.

**Structure (drives geometry)** — what the composition fixes:

1. Resample to 22.05 kHz, cut silence from both ends to 10 ms.
2. Estimate tuning as the circular mean of how far spectral peaks sit from equal temperament. No threshold, so it cannot flip.
3. Sum spectral energy into one band per semitone (C2 to B6), normalise each frame by its own level, log-compress.
4. Remove the low cepstral coefficients across the pitch axis. Those describe the broad spectral envelope, which is the instrument rather than the notes.
5. Fold to twelve pitch classes. What remains is "which pitch classes stand out now", independent of loudness, tone and tuning.
6. Find the song's tonal centre as the centre of mass of its pitch classes on the circle of fifths. Transposing a song rotates this angle with it, so turning the print by it removes the key without ever deciding what the key is.

**Flavour (drives colour)** — what the recording fixes: the first two cepstral coefficients of the spectrum in dB (overall tilt, and mid scoop), plus loudness relative to the song's own average. All three are differences, so volume cancels exactly. Bands stop at 8 kHz, inside what every common codec keeps.

**Drawing.** The print grows like a tree's cross-section. The song starts at the centre and each second adds a layer. The twelve pitch classes sit around the circle in fifths order, with the tonal centre at twelve o'clock. A layer is thicker toward the notes sounding at that moment:

```
thickness(angle) = exp(0.55 * songAverage(angle) + 1.2 * (thisSecond(angle) - songAverage(angle)))
```

A ridge marks every two seconds; where layers are too thin to resolve, ridges merge in octaves with a continuous crossfade. Each layer is tinted by mapping tilt and scoop linearly onto the a/b plane of OKLab, and loudness onto lightness.

## Measured

On 181 recordings from four artists (`tools/eval.mjs`), where 121 have at least one other version in the set:

| | same song, other recording | different songs |
|---|---|---|
| shape distance, median | 0.049 | 0.308 |
| shape distance, 10th to 90th percentile | 0.018 to 0.194 | 0.143 to 0.653 |
| colour distance, median (0.02 is just visible) | 0.088 | 0.134 |

- For 98 of 121 recordings, the nearest print by shape out of 180 candidates is another recording of the same song.
- A same-song pair is closer in shape than a different-song pair 92% of the time.

Same recording, re-delivered (`tools/robust.mjs`, three tracks, eight variants each, 512 px prints):

| variant | shape distance | colour distance | largest ridge movement |
|---|---|---|---|
| analysed twice | 0 (byte-identical image) | 0 | 0 |
| 48 kHz, -9 dB, mono | 0.0000 | 0.0000 | under 0.01 px |
| 0.5 s of lead-in silence | 0.0000 | 0.0001 | 0.13 px |
| MP3 320k / 128k | 0.0000 | 0.0001 / 0.004 | 0.09 / 0.27 px |
| Opus 96k | 0.0000 | 0.006 | 0.65 px |
| AAC 128k | 0.0001 | 0.003 | 1.62 px |

`npm test` checks the same properties on synthesised songs where the ground truth is exact, including transposition (geometry unchanged, tonal centre turned by the right amount).

## Limits

- **A print is a timeline.** A version with an added intro, a cut (radio edit) or a rearranged form shares its outline but drifts inside. Most of the 23 nearest-neighbour misses are these.
- **Musically similar songs look similar.** Two four-chord songs in the same mode with similar form share an outline, the way human fingerprints share loops and whorls, and differ in interior banding and colour. The closest different songs in the test set sit at a shape distance of 0.025. This is the price of continuity.
- **Lossy codecs move ridges by up to about 1.6 px** at 512 px. Colour stays well under the visible threshold.
- **Colour calibration** (`TONE_CAL` in `src/render.js`) is the centre and spread of tone over this 181-track library, fixed for every song. A broader library may want it re-measured; `tools/eval.mjs` prints the numbers.
- Stereo is mixed to mono first, so a file whose channels are exactly out of phase cancels. Stereo width, tuning and absolute key are measured and reported but not drawn.

## Layout

| | |
|---|---|
| `src/analyze.js` | audio to descriptor |
| `src/render.js` | descriptor to pixels |
| `src/compare.js` | shape distance and colour distance between two descriptors |
| `src/dsp.js` | FFT, resampler, DCT |
| `src/synth.js` | deterministic test songs |
| `src/app.js`, `src/worker.js`, `index.html` | the page |
| `tools/` | `print`, `sheet`, `eval`, `robust`, `serve` |
