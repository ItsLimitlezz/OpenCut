// The folders that the operator approved for the web editor with docker/folders.sh, for the parts of the server
// that read media. What the web may do with them is in server/web/folders.ts. No imports of other modules of the
// server: the media library itself uses this.
import { constants } from 'node:fs';
import { access, readFile, statfs } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** As docker/folders.sh writes it. */
export interface Approval {
  readonly name: string;
  /** Not from the mount: one that comes later is as writable as on the machine, also in a folder that is read-only here. */
  readonly writable: boolean;
  /** Which folder of a disk this is while its own disk or NAS is not mounted. Empty if it is always there. */
  readonly unmounted: string;
}

/** A NAS that is switched off does not answer at all. */
const ANSWER_MS = 4000;
const LOOK_AGAIN_MS = 10_000;

const parentFolder = () => process.env.OPENCHATCUT_FOLDERS_DIR ?? '';
export const approvals = (): readonly Approval[] => (parentFolder() ? JSON.parse(process.env.OPENCHATCUT_FOLDERS || '[]') : []);
export const placeOf = ({ name }: Approval) => join(parentFolder(), name);

const isInside = (root: string, path: string) => {
  const below = relative(root, path);
  return below !== '..' && !below.startsWith('../') && !isAbsolute(below);
};

/** The approved folder that a path is in. Asks no disk. */
function approvalOf(path: string): Approval | undefined {
  const parent = parentFolder();
  if (!parent || !isInside(parent, resolve(path))) return undefined;
  return approvals().find((approval) => isInside(placeOf(approval), resolve(path)));
}

/** Whether the folder is only the empty one on which its disk or NAS will be mounted. `mounts` is /proc/self/mountinfo. */
export function isDiskMissing(mounts: string, place: string, unmounted: string): boolean {
  if (!unmounted) return false;
  const plain = (field: string) => field.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
  // The last one is on top.
  const mount = mounts.split('\n').map((line) => line.split(' ')).findLast((fields) => fields[4] !== undefined && plain(fields[4]) === place);
  return mount !== undefined && plain(mount[3]!) === unmounted;
}

async function look(approval: Approval): Promise<boolean> {
  const place = placeOf(approval);
  try {
    if (isDiskMissing(await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''), place, approval.unmounted)) return false;
    // Unlike other questions, a NAS cannot leave this one to what the machine remembers.
    await statfs(place);
    await access(place, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** One look at a time for each folder: one that never ends would otherwise take one thread of this process after the other. */
const looks = new Map<string, Promise<boolean>>();
/** What did not answer the last time, each with the timer of the next look. */
const away = new Map<string, NodeJS.Timeout>();

export async function isReachable(approval: Approval): Promise<boolean> {
  const place = placeOf(approval);
  const running = looks.get(place) ?? look(approval).finally(() => looks.delete(place));
  looks.set(place, running);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((done) => { timer = setTimeout(done, ANSWER_MS, false); });
  const reachable = await Promise.race([running, late]).finally(() => clearTimeout(timer));
  clearTimeout(away.get(place));
  if (reachable) away.delete(place);
  // Not every use of a file asks before, so that its return has to be noticed without anybody asking.
  else away.set(place, setTimeout(() => void isReachable(approval), LOOK_AGAIN_MS).unref());
  return reachable;
}

/** The name of the approved folder that a path is in and that does not answer now, or null. For before anything touches the path. */
export async function unreachableFolder(path: string): Promise<string | null> {
  const approval = approvalOf(path);
  return approval && !await isReachable(approval) ? approval.name : null;
}

/**
 * The same as it was known last, without asking. For code that cannot wait: a disk that does not answer
 * would stop the whole server there.
 */
export function isKnownAway(path: string): boolean {
  const approval = approvalOf(path);
  return approval !== undefined && away.has(placeOf(approval));
}

/**
 * Whether a path of an approved folder is still in that folder when all links are followed. Others write there too,
 * and could put a link to something else in the place of a file that a project uses.
 */
export function leavesApprovedFolder(path: string, real: string): boolean {
  const approval = approvalOf(path);
  return approval !== undefined && !isInside(placeOf(approval), real);
}

/** So that one that is away is known before the first project is opened. */
export async function lookAtApprovedFolders(): Promise<void> {
  await Promise.all(approvals().map(isReachable));
}
