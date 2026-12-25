// The thread behind documents.ts.
import { parentPort, workerData } from 'node:worker_threads';
import { ApiError } from './contract.ts';
import { createDocumentTasks } from './document-tasks.ts';
import { type AnswerMessage, fromTaskError, type TaskMessage, toTaskError, type WorkerReply } from './documents.ts';

const answers = new Map<number, PromiseWithResolvers<void>>();
const reply = (message: WorkerReply) => parentPort!.postMessage(message);

function ask(message: Extract<WorkerReply, { ask: string }>): Promise<void> {
  const answer = Promise.withResolvers<void>();
  answers.set(message.id, answer);
  reply(message);
  return answer.promise;
}

parentPort!.on('message', (message: TaskMessage | AnswerMessage) => {
  const { id } = message;
  if ('answer' in message) {
    const { error } = message.answer;
    if (error) answers.get(id)?.reject(fromTaskError(error));
    else answers.get(id)?.resolve();
    answers.delete(id);
    return;
  }
  if (workerData !== process.env.OCC_BUILD_ID) {
    const error = new ApiError('unavailable', 'The server was updated while it was running. Restart it to go on.');
    return reply({ id, error: toTaskError(error) });
  }
  const tasks = createDocumentTasks({
    turn: () => ask({ id, ask: 'turn' }),
    approval: (part) => ask({ id, ask: 'approval', part }),
  });
  const run = tasks[message.task as keyof typeof tasks] as (args: unknown) => Promise<unknown>;
  run(message.args).then((result) => reply({ id, result }), (error: unknown) => reply({ id, error: toTaskError(error) }));
});
