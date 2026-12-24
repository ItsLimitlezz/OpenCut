// The folder that holds the backups: a file per backup, and an object per distinct file, named by its
// checksum. A file that did not change since the last backup is therefore neither read nor stored again.
//   format.json   objects/<ab>/<sha256>   snapshots/<id>.json   tmp/
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sha256File } from '../../shared/node-content-hash.ts';
import { ApiError } from '../headless/contract.ts';
import { entriesOf } from '../headless/records.ts';
import { claimFile } from '../headless/service-lock.ts';
import { atomicWriteFile, syncDirectory } from '../plugins/project-store-durable.ts';
import { type BackupFile, type Manifest, parseManifest, type StoredObject } from './manifest.ts';

const FORMAT = { format: 'openchatcut-backup', version: 1 };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

const objectPath = (sha256: string) => join('objects', sha256.slice(0, 2), sha256);

export interface ObjectProblem extends StoredObject {
  readonly problem: 'missing' | 'damaged';
  /** Within the folder of the backups. The next backup stores the file again once this is gone. */
  readonly file: string;
  /** Backups with the path that the file has in them. */
  readonly usedBy: readonly string[];
}

/** A file as it was when it was read. */
export type FileState = Pick<BackupFile, 'sizeBytes' | 'sha256' | 'mode' | 'mtimeMs'>;

/** Copy while hashing. The copy is on disk when this resolves. Undefined when there is no `source`. */
async function copyHashed(source: string, target: string): Promise<FileState | undefined> {
  const from = await open(source, 'r').catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!from) return undefined;
  try {
    // Before reading: a change from now on gives another time, so the next backup reads the file again.
    const { mode, mtimeMs } = await from.stat();
    const hash = createHash('sha256');
    let sizeBytes = 0;
    await pipeline(
      createReadStream('', { fd: from, autoClose: false }),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk);
          sizeBytes += chunk.length;
          done(null, chunk);
        },
      }),
      createWriteStream(target, { flags: 'wx', mode: 0o600, flush: true }),
    );
    return { sizeBytes, sha256: hash.digest('hex'), mode: mode & 0o777, mtimeMs };
  } finally {
    await from.close();
  }
}

export class Repository {
  readonly #root: string;
  constructor(root: string) {
    this.#root = root;
  }

  #object = (sha256: string) => join(this.#root, objectPath(sha256));

  /**
   * One backup or clean-up at a time: a clean-up removes what a running backup counts on.
   * What a killed one was writing goes away, or a few of them would fill the disk.
   */
  async claim(): Promise<() => void> {
    const release = claimFile(join(this.#root, 'lock'), 'Another backup is still running in this folder. Try again when it has ended.');
    try {
      await rm(join(this.#root, 'tmp'), { recursive: true, force: true });
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  async #storeObject(temporary: string, sha256: string): Promise<void> {
    const object = this.#object(sha256);
    await mkdir(dirname(object), { recursive: true, mode: 0o700 });
    await rename(temporary, object);
    await syncDirectory(dirname(object));
  }

  /** Undefined when the file is not there (any more). */
  async putFile(source: string): Promise<FileState | undefined> {
    const temporary = await this.temporary();
    try {
      const file = await copyHashed(source, temporary);
      if (file && !await this.has(file)) await this.#storeObject(temporary, file.sha256);
      return file;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async putText(text: string): Promise<StoredObject> {
    const object = { sizeBytes: Buffer.byteLength(text), sha256: digest(text) };
    if (await this.has(object)) return object;
    const temporary = await this.temporary();
    await atomicWriteFile(temporary, text);
    await this.#storeObject(temporary, object.sha256);
    return object;
  }

  /** A new path on the same disk. */
  async temporary(): Promise<string> {
    const folder = join(this.#root, 'tmp');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    return join(folder, randomUUID());
  }

  /** By size only. verify() reads the bytes. */
  async has({ sha256, sizeBytes }: StoredObject): Promise<boolean> {
    return stat(this.#object(sha256)).then(({ size }) => size === sizeBytes, () => false);
  }

  /** Write an object to a new file. Throws when it is missing or damaged. */
  async extract({ sha256 }: StoredObject, target: string, { mode, mtimeMs }: Partial<Pick<BackupFile, 'mode' | 'mtimeMs'>> = {}): Promise<void> {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if ((await copyHashed(this.#object(sha256), target))?.sha256 !== sha256) throw damaged(sha256);
    if (mode !== undefined) await chmod(target, mode);
    if (mtimeMs !== undefined) await utimes(target, mtimeMs / 1000, mtimeMs / 1000);
  }

  async readObject({ sha256 }: StoredObject): Promise<string> {
    const text = await readFile(this.#object(sha256), 'utf8').catch((error: unknown) => {
      if (isMissing(error)) throw damaged(sha256);
      throw error;
    });
    if (digest(text) !== sha256) throw damaged(sha256);
    return text;
  }

  /** The last step of a backup: without this file, there is no backup. */
  async addManifest(manifest: Manifest): Promise<void> {
    const text = JSON.stringify(manifest);
    await mkdir(join(this.#root, 'snapshots'), { recursive: true, mode: 0o700 });
    await atomicWriteFile(join(this.#root, 'snapshots', `${manifest.id}.json`), JSON.stringify({ sha256: digest(text), manifest }));
  }

  /** Newest first. The ids begin with the time. */
  async ids(): Promise<string[]> {
    return (await entriesOf(join(this.#root, 'snapshots')))
      .filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).sort().reverse();
  }

  async manifest(id: string): Promise<Manifest> {
    if (!(await this.ids()).includes(id)) throw new ApiError('not_found', `There is no backup ${id} in this folder. occ backup list shows them.`);
    let manifest: Manifest | null = null;
    try {
      const stored = JSON.parse(await readFile(join(this.#root, 'snapshots', `${id}.json`), 'utf8')) as { sha256: string; manifest: unknown };
      if (digest(JSON.stringify(stored.manifest)) === stored.sha256) manifest = parseManifest(stored.manifest);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (manifest?.id === id) return manifest;
    throw new ApiError('checksum_mismatch', `The list of files of backup ${id} is damaged, or a newer version wrote it. Use a newer version or another backup. If it is damaged, delete snapshots/${id}.json in the folder of the backups.`);
  }

  /** What is wrong with the objects of these backups. Reads every byte once. */
  async verify(manifests: readonly Manifest[]): Promise<ObjectProblem[]> {
    const users = new Map<string, { object: StoredObject; usedBy: string[] }>();
    for (const { id, object, path } of manifests.flatMap((manifest) => objectsOf(manifest).map((entry) => ({ id: manifest.id, ...entry })))) {
      const known = users.get(object.sha256);
      if (known) known.usedBy.push(`${id}: ${path}`);
      else users.set(object.sha256, { object, usedBy: [`${id}: ${path}`] });
    }
    const problems = [];
    for (const { object, usedBy } of users.values()) {
      const actual = await sha256File(this.#object(object.sha256)).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (actual !== object.sha256) problems.push({ ...object, problem: actual ? 'damaged' as const : 'missing' as const, file: objectPath(object.sha256), usedBy });
    }
    return problems;
  }

  /** Keep the newest backups and remove the rest, with every object that nothing needs any more. */
  async prune(keep: number): Promise<{ readonly removed: readonly string[]; readonly freedBytes: number }> {
    const ids = await this.ids();
    const removed = ids.slice(keep);
    const needed = new Set<string>();
    // First, because a list that cannot be read may name objects that are still needed.
    for (const id of ids.slice(0, keep)) for (const { object } of objectsOf(await this.manifest(id))) needed.add(object.sha256);
    for (const id of removed) await rm(join(this.#root, 'snapshots', `${id}.json`));
    let freedBytes = 0;
    for (const folder of await entriesOf(join(this.#root, 'objects'))) {
      for (const sha256 of await entriesOf(join(this.#root, 'objects', folder))) {
        if (needed.has(sha256)) continue;
        const path = join(this.#root, 'objects', folder, sha256);
        freedBytes += (await stat(path)).size;
        await rm(path);
      }
    }
    return { removed, freedBytes };
  }
}

function damaged(sha256: string): ApiError {
  return new ApiError('checksum_mismatch', `The backup is damaged: its file ${sha256} is missing or has changed. Restore another backup. occ backup verify shows which ones are whole.`);
}

function objectsOf({ files, originals }: Manifest): Array<{ readonly object: StoredObject; readonly path: string }> {
  return [
    ...files.map(({ path, sha256, sizeBytes }) => ({ object: { sha256, sizeBytes }, path })),
    ...originals.filter(({ isStored }) => isStored).map(({ name, sha256, sizeBytes }) => ({ object: { sha256: sha256!, sizeBytes: sizeBytes! }, path: name })),
  ];
}

/** `create` makes a backup folder of a missing or empty one. */
export async function openRepository(root: string, { create = false } = {}): Promise<Repository> {
  const marker = join(root, 'format.json');
  const text = await readFile(marker, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (text === undefined) {
    if (!create) throw new ApiError('not_found', `There are no backups in ${root}. Give the folder that occ backup create --to wrote to.`);
    if ((await entriesOf(root)).some((name) => name !== 'lost+found')) {
      throw new ApiError('conflict', `${root} already has other files. Choose an empty folder for the backups.`);
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    await atomicWriteFile(marker, JSON.stringify(FORMAT));
  } else if (text !== JSON.stringify(FORMAT)) {
    throw new ApiError('conflict', `The backups in ${root} are of a format that this version does not know. Use a newer version.`);
  }
  return new Repository(root);
}
