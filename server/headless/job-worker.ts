// The process of one job attempt. It runs the task of the job's kind and leaves the result in the
// attempt's folder. Everything else, such as storing it in the library, is up to the service.
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { seedKeystore } from '../keystore.ts';
import { JOB_KINDS } from './job-kinds.ts';
import { killProcesses } from './job-processes.ts';
import { type FrozenInput, type PaidRequest, sharedFolder, type TaskError, writeResult } from './job-record.ts';
import { BUILD_ID, type StartMessage, type StoredMessage, type WorkerMessage } from './job-runner.ts';

/** Without the callback, a service that has just died would end this process before it could end what it started. */
const tell = (message: WorkerMessage) => { if (process.connected) process.send!(message, () => undefined); };

const [{ kind, inputPath, folder, tempDir, paid, buildId }] = await once(process, 'message') as [StartMessage];
// The service has died, or it wants the job to stop.
process.once('disconnect', () => void killProcesses(tempDir, process.pid).finally(() => process.exit(1)));
// Nobody reads this any more when the service has died. That must not end this process before the line above has done its work.
for (const output of [process.stdout, process.stderr]) output.on('error', () => undefined);
// Not earlier, in the environment: tsx would have to compile everything again.
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = tempDir;
try {
  // If the memory runs out, the kernel should take this process and what it starts, not the service.
  writeFileSync('/proc/self/oom_score_adj', '500');
} catch {
  // Only Linux has this.
}
seedKeystore({});

let current = paid;
async function storePaid(next: PaidRequest): Promise<boolean> {
  const answer = once(process, 'message') as Promise<[StoredMessage]>;
  tell({ paid: current = next });
  const [{ stored }] = await answer;
  return stored;
}

function describe(error: unknown): TaskError {
  if (!(error instanceof Error)) return { message: String(error) };
  const { message, stack, code, failure } = error as Error & { code?: unknown; failure?: unknown };
  return { message, stack, code, failure };
}

async function work() {
  if (buildId !== BUILD_ID) {
    throw Object.assign(new Error('The worker is from another build than the service.'), { code: 'service_outdated' });
  }
  const { input } = JSON.parse(await readFile(inputPath, 'utf8')) as FrozenInput;
  const run = await JOB_KINDS.get(kind)!.task();
  if (!process.connected) process.exit(1); // The service died while this was loading, perhaps before anybody listened for that.
  return run(input, {
    folder,
    shared: sharedFolder(folder),
    update: (progress) => tell({ progress }),
    paid,
    async beforePaidRequest(provider) {
      if (current) throw new Error('This job has already sent its paid request.');
      if (!await storePaid({ provider, state: 'submitting' })) {
        throw Object.assign(new Error('The paid request was not sent, because the service could not record it first.'), { code: 'paid_request_refused' });
      }
    },
    async paidRequestAccepted(taskId) {
      // If this is not stored, a crash counts as unknown, which is still safe.
      await storePaid({ provider: current!.provider, state: 'accepted', taskId });
    },
  });
}

await writeResult(folder, await work().then((result) => ({ result }), (error: unknown) => ({ error: describe(error) })));
process.exit();
