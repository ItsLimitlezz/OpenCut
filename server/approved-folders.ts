// The folders that the operator approved for the web editor with docker/folders.sh, for the parts of the server
// that read media. What the web may do with them is in server/web/folders.ts. No imports of other modules of the
// server except for the disks: the media library itself uses this.
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { answers, disksBelow } from './approved-disks.ts';

/** As docker/folders.sh writes it. */
export interface Approval {
  readonly name: string;
  /** Not from the mount: one that comes later is as writable as on the machine, also in a folder that is read-only here. */
  readonly writable: boolean;
  /** Which folder of a disk this is while its own disk or NAS is not mounted. Empty if it is always there. */
  readonly unmounted: string;
  /** Where disks belong below it, also those that were away then. Missing in what an older script wrote. */
  readonly disks?: readonly string[];
}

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
  if (isDiskMissing(await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''), place, approval.unmounted)) return false;
  return await answers(place) && access(place, constants.R_OK | constants.X_OK).then(() => true, () => false);
}

/** The approved folders, and the disks below them, that did not answer the last time, each with the timer of the next look. */
const away = new Map<string, NodeJS.Timeout>();

function note(place: string, isHere: boolean, lookAgain: () => unknown): void {
  clearTimeout(away.get(place));
  if (isHere) away.delete(place);
  // Not every use of a file asks before, so that its return has to be noticed without anybody asking.
  else away.set(place, setTimeout(() => void lookAgain(), LOOK_AGAIN_MS).unref());
}

export async function isReachable(approval: Approval): Promise<boolean> {
  const isHere = await look(approval);
  note(placeOf(approval), isHere, () => isReachable(approval));
  return isHere;
}

/** The first disk that is away on the way to a path in an approved folder, or below it with `path` undefined. */
async function diskAway(approval: Approval, path?: string): Promise<string | undefined> {
  const { all, isAway } = await disksBelow(placeOf(approval), approval.disks);
  const states = await Promise.all(all.filter((disk) => path === undefined || isInside(disk, path)).map(async (disk) => {
    const isGone = await isAway(disk);
    note(disk, !isGone, () => diskAway(approval, disk));
    return isGone ? disk : undefined;
  }));
  return states.find((disk) => disk !== undefined);
}

/**
 * What does not answer now of the approved folder that a path is in: its name, or that of a disk in it. Null if
 * everything does. For before anything touches the path.
 */
export async function unreachableFolder(path: string): Promise<string | null> {
  const approval = approvalOf(path);
  if (!approval) return null;
  if (!await isReachable(approval)) return approval.name;
  const disk = await diskAway(approval, resolve(path));
  return disk === undefined ? null : join(approval.name, relative(placeOf(approval), disk));
}

/**
 * The same as it was known last, without asking. For code that cannot wait: a disk that does not answer
 * would stop the whole server there.
 */
export function isKnownAway(path: string): boolean {
  const target = resolve(path);
  return away.size > 0 && [...away.keys()].some((place) => isInside(place, target));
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
  await Promise.all(approvals().map(async (approval) => await isReachable(approval) && diskAway(approval)));
}
