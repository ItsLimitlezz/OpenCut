// The disks and NAS below an approved folder, such as /mnt/nas in /mnt. While one is away, the folder for it is an
// ordinary one, empty and on another disk: what the server wrote there would fill that disk, and disappear once the
// right one is back. So the server has to know where a disk belongs. docker/folders.sh says it for those that it
// knows, and this remembers every other one that it ever saw. No imports of other modules of the server.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** A NAS that is switched off does not answer at all. */
const ANSWER_MS = 4000;
/** Not a disk: Docker's own, if its files are in an approved folder. They come and go with each container. */
const NO_DISKS = new Set(['overlay', 'nsfs']);

export interface Mount {
  readonly at: string;
  readonly type: string;
}

/** `text` is /proc/self/mountinfo. A mount that covers another one comes later. */
export function mountsIn(text: string): Mount[] {
  const plain = (field: string) => field.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
  return text.split('\n').flatMap((line) => {
    const fields = line.split(' ');
    const type = fields[fields.indexOf('-', 6) + 1];
    return fields[4] && type ? [{ at: plain(fields[4]), type }] : [];
  });
}

const isBelow = (folder: string, path: string) => path.startsWith(`${folder}/`);

/** Beside the settings and not in the library, which may be on one of these disks itself. */
const memory = () => join(homedir(), '.openchatcut', 'approved-disks.json');
let remembered: Set<string> | undefined;

function known(): Set<string> {
  if (remembered) return remembered;
  let paths: unknown = [];
  try {
    paths = JSON.parse(readFileSync(memory(), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[folders] cannot read which disks were in approved folders:', error);
  }
  remembered = new Set(Array.isArray(paths) ? paths.filter((path) => typeof path === 'string') : []);
  return remembered;
}

function remember(paths: readonly string[]): void {
  const all = known();
  const before = all.size;
  for (const path of paths) all.add(path);
  if (all.size === before) return;
  try {
    mkdirSync(dirname(memory()), { recursive: true });
    writeFileSync(`${memory()}.new`, JSON.stringify([...all]), { mode: 0o600, flush: true });
    renameSync(`${memory()}.new`, memory());
  } catch (error) {
    // Until the next restart this process still knows it.
    console.error('[folders] cannot remember which disks are in approved folders:', error);
  }
}

/** One at a time for each disk: one that never ends would otherwise take one thread of this process after the other. */
const questions = new Map<string, Promise<boolean>>();
async function answers(disk: string): Promise<boolean> {
  // Unlike other questions, a NAS cannot leave this one to what the machine remembers.
  const running = questions.get(disk) ?? statfs(disk).then(() => true, () => false).finally(() => questions.delete(disk));
  questions.set(disk, running);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, ANSWER_MS, false); });
  return Promise.race([running, late]).finally(() => clearTimeout(timer));
}

export interface Disks {
  /** Whether a disk belongs exactly there and is not mounted. */
  isMissing(path: string): boolean;
  /** The same, or the disk that is mounted exactly there does not answer. For before anything touches the path. */
  isAway(path: string): Promise<boolean>;
  /** The kind of file system that a path is on. */
  typeOf(path: string): string | undefined;
}

/** The disks below an approved folder as they are now. `expected` are those that docker/folders.sh knew, seen from the folder. */
export async function disksBelow(folder: string, expected: readonly string[] = []): Promise<Disks> {
  const mounts = mountsIn(await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''));
  const mounted = new Set(mounts.filter(({ at, type }) => isBelow(folder, at) && !NO_DISKS.has(type)).map(({ at }) => at));
  remember([...mounted]);
  // Only Linux says what is mounted.
  const belongs = mounts.length ? new Set([...known(), ...expected.map((path) => join(folder, path))]) : new Set<string>();
  const typeOf = (path: string) => mounts.filter(({ at }) => at === '/' || at === path || isBelow(at, path))
    .reduce<Mount | undefined>((best, mount) => (best && best.at.length > mount.at.length ? best : mount), undefined)?.type;
  // Linux mounts what is in such a folder when somebody opens it, and takes it away again after a while.
  const isOnDemand = (path: string) => typeOf(dirname(path)) === 'autofs';
  const isMissing = (path: string) => belongs.has(path) && !mounted.has(path) && !isOnDemand(path);
  return {
    isMissing,
    isAway: async (path) => isMissing(path) || ((mounted.has(path) || isOnDemand(path)) && !await answers(path)),
    typeOf,
  };
}
