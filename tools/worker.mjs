import { parentPort } from 'node:worker_threads';
import { describeFile } from './lib.mjs';

parentPort.on('message', async ({ id, path, cacheDir, opts }) => {
  try {
    const desc = await describeFile(path, { cacheDir, opts });
    parentPort.postMessage({ id, desc });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error?.message || error) });
  }
});
