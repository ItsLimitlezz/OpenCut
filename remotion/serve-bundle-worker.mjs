// The worker of buildInWorker() in serve-bundle.mjs.
import { workerData } from 'node:worker_threads';
import { buildBundle } from './serve-bundle.mjs';

await buildBundle(workerData);
