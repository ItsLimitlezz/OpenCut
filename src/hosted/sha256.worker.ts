import { sha256Hex } from './sha256';

self.onmessage = async (event: MessageEvent<File>) => {
  try {
    self.postMessage({ sha256: await sha256Hex(event.data) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
