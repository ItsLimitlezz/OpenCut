// Approved folders for a verify, as docker/folders.sh would make them. Import test-library.ts first.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_ROOT } from '../headless/test-library.ts';

/** Every approved folder of the verify is in it. */
export const FOLDERS_DIR = join(TEST_ROOT, 'folders');

/** Approves exactly these, and returns where each is. Name to whether it may be written. `disks` is where in each a disk belongs. */
export function approveForTest(folders: Readonly<Record<string, 'read' | 'write'>>, disks: Readonly<Record<string, readonly string[]>> = {}): Record<string, string> {
  process.env.OPENCHATCUT_FOLDERS_DIR = FOLDERS_DIR;
  process.env.OPENCHATCUT_FOLDERS = JSON.stringify(
    Object.entries(folders).map(([name, mode]) => ({ name, writable: mode === 'write', unmounted: '', disks: disks[name] ?? [] })));
  return Object.fromEntries(Object.keys(folders).map((name) => {
    const place = join(FOLDERS_DIR, name);
    mkdirSync(place, { recursive: true });
    return [name, place];
  }));
}
