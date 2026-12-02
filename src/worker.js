// Analysis and rendering off the main thread.
import { analyze } from './analyze.js';
import { render } from './render.js';

self.onmessage = ({ data: { id, channels, sampleRate, size } }) => {
  try {
    const desc = analyze(channels, sampleRate);
    if (!desc) { self.postMessage({ id, error: 'Nothing to measure: the audio is silent or under a few seconds long.' }); return; }
    const image = render(desc, size);
    self.postMessage({ id, desc, image }, [image.data.buffer]);
  } catch (error) {
    self.postMessage({ id, error: String(error?.message || error) });
  }
};
