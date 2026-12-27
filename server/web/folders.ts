// The folders of the machine that its operator approved with docker/folders.sh, such as those of a NAS. The web
// editor may look into these and into nothing else, and no answer says where on the machine they are.
import { constants } from 'node:fs';
import { access, lstat, mkdir, opendir, readFile, readlink, realpath, stat, statfs } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import type { ApprovedFolder, ApprovedFolderEntry, ApprovedFolderListing, ApprovedPath, FolderWriteProblem } from '../../shared/hosted-editor.ts';
import { type Disks, disksBelow } from '../approved-disks.ts';
import { directoryMediaKind } from '../directory-watch-import.ts';
import { ApiError } from '../headless/contract.ts';
import type { WebCall } from './contract.ts';

/** How many names of a folder are read, and how many entries an answer has. */
const MAX_NAMES = 20_000;
const MAX_ENTRIES = 2000;
/** A NAS that is switched off does not answer at all. */
const ANSWER_MS = 4000;

/** As docker/folders.sh writes it. */
interface Approval {
  readonly name: string;
  /** Not from the mount: one that comes later is as writable as on the machine, also in a folder that is read-only here. */
  readonly writable: boolean;
  /** Which folder of a disk this is while its own disk or NAS is not mounted. Empty if it is always there. */
  readonly unmounted: string;
  /** Where disks belong below it, also those that were away then. Missing in what an older script wrote. */
  readonly disks?: readonly string[];
}

const parentFolder = () => process.env.OPENCHATCUT_FOLDERS_DIR ?? '';
const approvals = (): readonly Approval[] => (parentFolder() ? JSON.parse(process.env.OPENCHATCUT_FOLDERS || '[]') : []);
const placeOf = ({ name }: Approval) => join(parentFolder(), name);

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
async function isReachable(approval: Approval): Promise<boolean> {
  const place = placeOf(approval);
  const running = looks.get(place) ?? look(approval).finally(() => looks.delete(place));
  looks.set(place, running);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, ANSWER_MS, false); });
  return Promise.race([running, late]).finally(() => clearTimeout(timer));
}

export async function approvedFolders(): Promise<ApprovedFolder[]> {
  return Promise.all(approvals().map(async (approval) => (
    { name: approval.name, writable: approval.writable, reachable: await isReachable(approval) })));
}

const cannotOpen = (name: string) => new ApiError(
  'unavailable', `The server cannot open the folder "${name}". Its disk or NAS may be off, or not mounted, or closed to the user with the number 1000.`);

/** An approved folder that can be opened now. */
interface Place {
  readonly approval: Approval;
  readonly root: string;
  readonly disks: Disks;
}

async function reach(name: string): Promise<Place> {
  const approval = approvals().find((candidate) => candidate.name === name);
  if (!approval) throw new ApiError('not_found', 'No folder with this name is approved on the server.');
  if (!await isReachable(approval)) throw cannotOpen(name);
  const root = await realpath(placeOf(approval));
  return { approval, root, disks: await disksBelow(root, approval.disks) };
}

/** "a/b" of any spelling. What would lead out of the folder is refused before the disk is asked. */
function partsOf(path: string): string[] {
  const parts = path.split('/').filter((part) => part && part !== '.');
  if (path.includes('\0') || parts.includes('..')) throw new ApiError('invalid_request', 'path must be inside the approved folder.');
  return parts;
}

const nothingThere = (name: string) => new ApiError('not_found', `This file or folder is not in "${name}" any more.`);

/** As many links as Linux follows. */
const MAX_LINKS = 40;

/**
 * Like realpath(), but one step at a time: it asks a disk before it touches it, and never sets foot out of the folder.
 * A link that leads out of it gets the same answer as if it were missing, so that it does not tell what else the
 * machine has.
 */
async function resolveIn({ approval: { name }, root, disks }: Place, parts: readonly string[], mayBeNew = false): Promise<string> {
  const left = [...parts];
  let at = root;
  for (let links = 0; left.length;) {
    const part = left.shift()!;
    if (part === '..') {
      if (at === root) throw nothingThere(name);
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    if (await disks.isAway(next)) throw cannotOpen([name, ...parts].join('/'));
    const link = await lstat(next).then((info) => (info.isSymbolicLink() ? readlink(next) : null)).catch((error: NodeJS.ErrnoException) => {
      // A link that leads nowhere is there. To write through it could end anywhere.
      if (error.code === 'ENOENT' && mayBeNew && !links && !left.length) return null;
      throw nothingThere(name);
    });
    if (link === null) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS || isAbsolute(link)) throw nothingThere(name);
    left.unshift(...link.split('/').filter((step) => step && step !== '.'));
  }
  return at;
}

/** Disks on which nobody owns a file, so that only an option of the mount says who may write. */
const WITHOUT_OWNERS = new Set(['vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'cifs', 'smb3']);

async function writeProblem({ approval, disks }: Place, path: string): Promise<FolderWriteProblem | undefined> {
  if (!approval.writable) return 'read-only';
  return access(path, constants.W_OK).then(() => undefined, ({ code }: NodeJS.ErrnoException) => {
    if (code === 'EROFS') return 'read-only';
    return WITHOUT_OWNERS.has(disks.typeOf(path) ?? '') ? 'mount' : 'owner';
  });
}

/**
 * The real path of something in an approved folder. A link that leads out of the folder counts as missing.
 * With `write`, the folder must be approved for writing, and the last part of the path need not exist yet.
 * Never put the result into an answer. Throws an ApiError: not_found, unavailable, forbidden or invalid_request.
 */
export async function resolveApproved(folder: string, relativePath: string, { write = false }: { readonly write?: boolean } = {}): Promise<string> {
  const parts = partsOf(relativePath);
  const place = await reach(folder);
  if (write && !place.approval.writable) {
    throw new ApiError('forbidden', `The folder "${folder}" is approved for reading only. On the server, docker/folders.sh add --writable changes that.`);
  }
  const path = await resolveIn(place, parts, write);
  if (write && await writeProblem(place, await lstat(path).then(() => path, () => dirname(path)))) {
    throw new ApiError('unavailable', `The server may not write into "${[folder, ...parts].join('/')}". Let the user with the number 1000 do that.`);
  }
  return path;
}

const { compare } = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const rank = ({ name, kind }: ApprovedFolderEntry) => Number(kind !== 'directory') * 2 + Number(name.startsWith('.'));

/** The folders and media files in one folder: folders first, both as people count, and hidden ones last. */
export async function browseApproved(name: string, relativePath: string): Promise<ApprovedFolderListing> {
  const parts = partsOf(relativePath);
  const place = await reach(name);
  const directory = await resolveIn(place, parts);
  const found: ApprovedFolderEntry[] = [];
  const add = (entry: string, isDirectory: boolean) => {
    const kind = isDirectory ? 'directory' : directoryMediaKind(entry);
    if (kind) found.push({ name: entry, kind, ...(place.disks.isMissing(join(directory, entry)) ? { reachable: false } : {}) });
  };
  let read = 0;
  try {
    for await (const entry of await opendir(directory)) {
      if (++read > MAX_NAMES) break;
      // Not UTF-8, so nobody can ask for it by this name.
      if (entry.name.includes('\ufffd')) continue;
      if (entry.isDirectory() || entry.isFile()) add(entry.name, entry.isDirectory());
      else if (entry.isSymbolicLink()) {
        const target = await resolveIn(place, [...parts, entry.name]).then(stat).catch(() => null);
        if (target?.isDirectory() || target?.isFile()) add(entry.name, target.isDirectory());
      }
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOTDIR' || code === 'ENOENT') throw nothingThere(name);
    if (code === 'EACCES' || code === 'EPERM') throw new ApiError('unavailable', 'The server may not open this folder. Let the user with the number 1000 read it.');
    throw error;
  }
  found.sort((a, b) => rank(a) - rank(b) || compare(a.name, b.name));
  const entries = await Promise.all(found.slice(0, MAX_ENTRIES).map(async (entry) => {
    if (entry.kind === 'directory') return entry;
    const size = await stat(join(directory, entry.name)).then((info) => info.size, () => undefined);
    return size === undefined ? entry : { ...entry, size };
  }));
  const cannotWrite = await writeProblem(place, directory);
  return { folder: name, path: parts.join('/'), entries, truncated: read > MAX_NAMES || found.length > MAX_ENTRIES, ...(cannotWrite ? { cannotWrite } : {}) };
}

const REFUSED: Readonly<Record<string, ConstructorParameters<typeof ApiError>>> = {
  EEXIST: ['conflict', 'There is something with this name already.'],
  ENOSPC: ['storage_full', 'The disk is full.'],
  EDQUOT: ['storage_full', 'The disk is full.'],
};

/** A new folder in one that is there. */
async function createFolder(body: WebCall['body']): Promise<ApprovedPath> {
  const { folder, path, name } = body ?? {};
  if (typeof folder !== 'string' || typeof path !== 'string' || typeof name !== 'string') {
    throw new ApiError('invalid_request', 'folder, path and name must be texts.');
  }
  // eslint-disable-next-line no-control-regex
  if (!name.trim() || name === '.' || name === '..' || /[/\\\u0000-\u001f\u007f]/.test(name) || Buffer.byteLength(name) > 255) {
    throw new ApiError('invalid_request', 'This cannot be the name of a folder.');
  }
  await mkdir(join(await resolveApproved(folder, path, { write: true }), name)).catch(({ code }: NodeJS.ErrnoException) => {
    if (code === 'ENOENT' || code === 'ENOTDIR') throw nothingThere(folder);
    throw new ApiError(...REFUSED[code ?? ''] ?? ['invalid_request', 'The disk does not take this name, or no new folders.']);
  });
  return { folder, path: [...partsOf(path), name].join('/') };
}

/** Without a folder all of them, with one what is in it, and by POST a new one. */
export async function handleApprovedFolders({ req, url, body }: WebCall, res: ServerResponse): Promise<void> {
  const folder = url.searchParams.get('folder');
  const answer = req.method === 'POST' ? await createFolder(body)
    : folder === null ? { folders: await approvedFolders() }
      : await browseApproved(folder, url.searchParams.get('path') ?? '');
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(answer));
}
