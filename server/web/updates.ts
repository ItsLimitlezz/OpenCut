// The button "Update server". This process cannot update anything: it leaves one word in a folder of its
// container, and docker/update-helper.sh on the machine picks it up and writes back how it stands.
import { readFile, stat, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SERVER_UPDATE_ERRORS, type ServerUpdate, type ServerUpdateAction, type ServerVersion,
} from '../../shared/hosted-editor.ts';
import { ApiError } from '../headless/contract.ts';
import { unfinishedJobs } from '../headless/jobs.ts';
import type { WebCall } from './contract.ts';

/** As in the helper, for which this is always /tmp. */
const folder = () => join(tmpdir(), 'occ-update');
/** The helper shows every two seconds that it is there, but not while it looks for a new version or installs it. */
const ALIVE_MS = 15_000;
const BUSY_MS = 30 * 60_000;

/** What was asked for last, until the helper writes down that it has begun. */
let asked: { readonly action: ServerUpdateAction; readonly at: number } | null = null;
const PICKED_UP_MS = 60_000;

const MAX_LINES = { titles: 20, detail: 8 };
const MAX_LINE_LENGTH = 300;

const age = (name: string) => stat(join(folder(), name)).then(({ mtimeMs }) => Date.now() - mtimeMs, () => Infinity);

function versionIn(text: string | undefined): ServerVersion | null {
  const [, commit, date] = /^([\da-f]{40}) (\S{10,40})$/.exec(text ?? '') ?? [];
  return commit && date && !Number.isNaN(Date.parse(date)) ? { commit, date } : null;
}

/** Whatever runs in the container could have written this, so nothing in it is taken as it is. */
function parse(text: string): Omit<ServerUpdate, 'helper' | 'jobs'> {
  const values = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const [, name, value] = /^([a-z]+) (.*)$/.exec(line) ?? [];
    if (name) values.set(name, [...values.get(name) ?? [], value!.slice(0, MAX_LINE_LENGTH)]);
  }
  const one = (name: string) => values.get(name)?.[0];
  const phase = one('phase');
  return {
    phase: phase === 'checking' || phase === 'updating' ? phase : 'idle',
    installed: versionIn(one('installed')),
    latest: versionIn(one('latest')),
    count: /^\d{1,6}$/.test(one('count') ?? '') ? Number(one('count')) : 0,
    titles: (values.get('title') ?? []).slice(0, MAX_LINES.titles),
    building: values.has('building'),
    error: SERVER_UPDATE_ERRORS.find((error) => error === one('error')) ?? null,
    detail: (values.get('detail') ?? []).slice(-MAX_LINES.detail),
  };
}

export async function serverUpdate(): Promise<ServerUpdate> {
  const [text, aliveMs, stateMs] = await Promise.all([
    readFile(join(folder(), 'state'), 'utf8').catch(() => ''), age('alive'), age('state'),
  ]);
  const state = parse(text);
  if (asked && (Date.now() - stateMs > asked.at || Date.now() - asked.at > PICKED_UP_MS)) asked = null;
  const helper = aliveMs < ALIVE_MS || stateMs < (state.phase === 'idle' ? ALIVE_MS : BUSY_MS);
  return {
    ...(helper ? state : parse('')),
    ...(helper && asked ? { phase: asked.action === 'check' ? 'checking' : 'updating' } : {}),
    helper,
    jobs: unfinishedJobs().length,
  };
}

async function ask(action: ServerUpdateAction): Promise<void> {
  if (!(await serverUpdate()).helper) {
    throw new ApiError('unavailable', 'Nothing on this machine carries out updates. Start it there with: ./docker/update-helper.sh install');
  }
  const at = Date.now();
  await writeFile(join(folder(), 'request'), action, { mode: 0o600 });
  asked = { action, at };
}

export async function handleServerUpdate({ req, body }: WebCall, res: ServerResponse): Promise<void> {
  if (req.method === 'POST') {
    const action = body?.action;
    if (action !== 'check' && action !== 'update') throw new ApiError('invalid_request', 'action must be "check" or "update".');
    await ask(action);
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(await serverUpdate()));
}
