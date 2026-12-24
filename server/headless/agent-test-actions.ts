// External actions that only the verifies know. Their provider is a file with a line for each request
// that reached it, so requests are counted across processes, also when one of them is killed.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { type ExternalAction, registerExternalAction, SubmissionRefused } from './agent-actions.ts';

type Act = 'accept' | 'refuse' | 'lose' | 'hang' | 'die-before' | 'die-after';
export type FakeInput = {
  readonly provider: string;
  readonly prompt: string;
  readonly act: Act;
};

export const requestsTo = (provider: string): string[] => (
  existsSync(provider) ? readFileSync(provider, 'utf8').trimEnd().split('\n') : []
);

const die = () => { process.kill(process.pid, 'SIGKILL'); };

/** Lookups get no input, so they ask the provider that was used last. */
export const fake = { provider: '', lookup: 'answer' as 'answer' | 'fail' | 'die' | 'hang', lookups: 0, aborted: false };

const action = (name: string, more: Partial<ExternalAction<FakeInput>> = {}): ExternalAction<FakeInput> => ({
  name,
  description: 'Generate a fake video.',
  effect: 'paid',
  inputSchema: {
    type: 'object',
    properties: { provider: { type: 'string' }, prompt: { type: 'string' }, act: { type: 'string' } },
    required: ['provider', 'prompt', 'act'],
    additionalProperties: false,
  },
  estimate: ({ prompt }) => ({ costUsd: 0.5, note: `One video of "${prompt.slice(0, 50)}".` }),
  async submit({ provider, act }, { submissionId, signal }) {
    fake.provider = provider;
    if (act === 'die-before') die();
    if (act === 'refuse') throw new SubmissionRefused('The provider refused the prompt.');
    appendFileSync(provider, `${submissionId}\n`);
    if (act === 'die-after') die();
    if (act === 'lose') throw new Error('socket hang up');
    if (act === 'hang') await new Promise(() => { signal.addEventListener('abort', () => appendFileSync(`${provider}.aborted`, 'x')); });
    return { jobId: `task-${submissionId}` };
  },
  async lookup({ submissionId, signal }) {
    fake.lookups += 1;
    if (fake.lookup === 'die') die();
    if (fake.lookup === 'hang') await new Promise(() => { signal.addEventListener('abort', () => { fake.aborted = true; }); });
    if (fake.lookup === 'fail') throw new Error('provider is down');
    return requestsTo(fake.provider).includes(submissionId) ? `task-${submissionId}` : undefined;
  },
  ...more,
});

registerExternalAction(action('fake_video'));
registerExternalAction(action('fake_blind', { lookup: undefined }));
registerExternalAction(action('fake_post', { effect: 'upload', estimate: () => ({ costUsd: null, note: 'The provider names no price.' }) }));
