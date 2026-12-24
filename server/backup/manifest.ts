// What one backup holds. The manifest names every file with its checksum; the bytes are in the
// repository's objects, which all backups share.
import { isAbsolute, normalize } from 'node:path';
import Ajv from 'ajv';
import { isSafeUploadName } from '../media-dir.ts';

/** The folders of a library. Each can be somewhere else on another machine. */
export type Area = 'library' | 'keys' | 'media';

export interface StoredObject {
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface BackupFile extends StoredObject {
  readonly area: Area;
  /** Within the area, with / between folders. */
  readonly path: string;
  readonly mode: number;
  readonly mtimeMs: number;
}

/** Media that the library only refers to, because it was imported from where it is. */
export interface Original extends Partial<StoredObject> {
  /** Of the media in the library. */
  readonly name: string;
  readonly sourcePath: string;
  readonly mtimeMs?: number;
  /** Whether the backup has the file itself. */
  readonly isStored: boolean;
}

export interface Manifest {
  readonly version: 1;
  readonly id: string;
  /** Milliseconds since the Unix epoch. */
  readonly createdAt: number;
  readonly appVersion: string;
  /** PRAGMA user_version of the project database. */
  readonly libraryFormat: number;
  /** Where the media was, to translate the paths in the inputs of jobs. */
  readonly mediaFolders: readonly string[];
  readonly files: readonly BackupFile[];
  readonly originals: readonly Original[];
  /** Media that projects use and that was not in the library. */
  readonly missing: readonly string[];
  /** Files with secrets, which a backup never holds. */
  readonly secrets: readonly string[];
}

const TEXTS = { type: 'array', items: { type: 'string' } };
const OBJECT = { sizeBytes: { type: 'integer', minimum: 0 }, sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } };
const isManifest = new Ajv({ strict: true }).compile<Manifest>({
  type: 'object',
  properties: {
    version: { const: 1 },
    id: { type: 'string', pattern: '^\\d{8}T\\d{9}Z$' },
    createdAt: { type: 'integer' },
    appVersion: { type: 'string' },
    libraryFormat: { type: 'integer' },
    mediaFolders: TEXTS,
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ...OBJECT, area: { enum: ['library', 'keys', 'media'] }, path: { type: 'string' }, mode: { type: 'integer' }, mtimeMs: { type: 'number' } },
        required: ['area', 'path', 'sizeBytes', 'sha256', 'mode', 'mtimeMs'],
      },
    },
    originals: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ...OBJECT, name: { type: 'string' }, sourcePath: { type: 'string' }, mtimeMs: { type: 'number' }, isStored: { type: 'boolean' } },
        required: ['name', 'sourcePath', 'isStored'],
      },
    },
    missing: TEXTS,
    secrets: TEXTS,
  },
  required: ['version', 'id', 'createdAt', 'appVersion', 'libraryFormat', 'mediaFolders', 'files', 'originals', 'missing', 'secrets'],
});

/** A restore writes to these paths, so none may lead out of its area. */
const staysInside = (path: string) => !path.includes('\0') && !isAbsolute(path) && !/^\.\.?(?:[\\/]|$)/.test(normalize(path));

/** Null when this version cannot use it. */
export function parseManifest(value: unknown): Manifest | null {
  return isManifest(value)
    && value.files.every(({ path }) => staysInside(path)) && value.originals.every(({ name }) => isSafeUploadName(name))
    ? value
    : null;
}
