// Throwaway library for the headless verifies. Import this before any other module
// of the app: runtime-profile.ts fixes the data directory when it first loads, and a
// verify that misses that reads and writes the developer's real projects.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, type Stats, writeFileSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { ApiError, type ErrorCode, type OperationContext, type Principal, type Scope } from './contract.ts';

/** Everything this verify writes lives here and is removed on exit. */
export const TEST_ROOT = mkdtempSync(join(tmpdir(), 'occ-headless-'));
/** An approved import root. */
export const MEDIA_ROOT = join(TEST_ROOT, 'media-root');
export const OPERATOR_TOKEN = 'verify-operator-token';

for (const name of [
  'OPENCHATCUT_DEV_PROFILE_ID', 'OPENCHATCUT_MCP_TOKEN_FILE', 'OPENCHATCUT_PROVIDER_KEYS_FILE',
  'OPENCHATCUT_PROJECT_STORE_AUTH_DIR', 'OPENCHATCUT_GENERATION_JOB_STORE', 'OPENCHATCUT_RUN_RECOVERY_DB', 'MEDIA_DIR',
  'OCC_URL', 'OCC_TOKEN_FILE',
]) delete process.env[name];
isolateVerifyHome(TEST_ROOT);
process.env.OPENCHATCUT_DATA_DIR = join(TEST_ROOT, 'library');
// As in the container. The default is .env.local of the checkout, with the developer's own keys.
process.env.OPENCHATCUT_SETTINGS_FILE = join(TEST_ROOT, 'library', 'settings.env');
process.env.OPENCHATCUT_MCP_TOKEN = OPERATOR_TOKEN;
// For services that a verify starts. To import in its own process, it must also call seedKeystore().
process.env.AGENT_IMPORT_ROOTS = MEDIA_ROOT;
mkdirSync(MEDIA_ROOT, { recursive: true });
process.on('exit', () => rmSync(TEST_ROOT, { recursive: true, force: true }));

export function principal(scopes: readonly Scope[], projectId?: string): Principal {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'verify key',
    scopes,
    ...(projectId ? { projectId } : {}),
  };
}

/** Makes the key of principal() a real one. Its rights are looked up again before what a run asked for is approved. */
export async function storeKeyOfPrincipal(scopes: readonly Scope[]): Promise<void> {
  const { runtimeProfile } = await import('../runtime-profile.ts');
  const { id, name } = principal(scopes);
  const folder = join(runtimeProfile().authDir, 'machines');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, `${id}.json`), JSON.stringify({ id, name, scopes, createdAt: 1, secretSha256: '0'.repeat(64) }));
}

/** Somebody who is logged in to the web editor. */
export const webPrincipal = (scopes: readonly Scope[], projectId?: string): Principal => (
  { ...principal(scopes, projectId), id: 'user:verify' });

export function contextFor(caller: Principal, signal = new AbortController().signal): OperationContext {
  return { principal: caller, signal };
}

/** Returns the ApiError with which `work` was refused. */
export async function refused(work: Promise<unknown>, code: ErrorCode, message?: RegExp): Promise<ApiError> {
  const error = await work.then(
    (value) => assert.fail(`expected ${code}, got ${JSON.stringify(value)?.slice(0, 300)}`),
    (reason: unknown) => reason,
  );
  assert(error instanceof ApiError, `expected ${code}, got ${String(error)}`);
  assert.equal(error.code, code, error.message);
  if (message) assert.match(error.message, message);
  return error;
}

/**
 * Until the returned function is called no file gets to the disk, as if it were full: none at all, or
 * none of those that `isRefused` picks, for which it may take its time. The database still does. Unlike missing permission, this stops root too.
 */
export async function fillDisk(isRefused: (file: Stats) => boolean | Promise<boolean> = () => true): Promise<() => void> {
  const handle = await open(TEST_ROOT, 'r');
  const prototype = Object.getPrototypeOf(handle) as { sync(): Promise<void> };
  await handle.close();
  const { sync } = prototype;
  prototype.sync = async function (this: FileHandle) {
    if (await isRefused(await this.stat())) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return sync.call(this);
  };
  return () => { prototype.sync = sync; };
}

/** A project with `items` text clips, item-0, item-1, …, each one second long. */
export async function createTestProject(
  name = 'Verify project',
  items = 2,
): Promise<{ readonly id: string; readonly revision: string }> {
  const { createExternalProject } = await import('../external-agent/projects.ts');
  const { getStoredEntry, setStoredEntry } = await import('../plugins/project-store.ts');
  const { loadOfflineStoredProject } = await import('../external-agent/offline-project-store.ts');
  const { id } = await createExternalProject({ name }, 'Sequence 1');
  const key = `project:${id}`;
  const doc = (await getStoredEntry(key)).value as ProjectDoc;
  const [timeline] = doc.timelines;
  await setStoredEntry(key, {
    ...doc,
    timelines: [{
      ...timeline!,
      items: Array.from({ length: items }, (_, index) => ({
        id: `item-${index}`,
        track: 'track_v1',
        kind: 'text',
        name: `Title ${index}`,
        startFrame: index * 30,
        durationInFrames: 30,
        props: { text: `Title ${index}` },
      })),
    }],
  });
  const stored = await loadOfflineStoredProject(id);
  if (!stored) throw new Error('test project was not stored');
  return { id, revision: stored.revision };
}

/** Writes a valid 8 kHz mono WAV; a different `seed` gives different content. */
export function writeWav(path: string, seconds = 0.5, seed = 1): void {
  const samples = Math.round(8000 * seconds);
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    wav.writeInt16LE(Math.round(Math.sin((index * seed) / 5) * 8000), 44 + index * 2);
  }
  writeFileSync(path, wav);
}
