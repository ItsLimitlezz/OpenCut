// Finished files that clients download. Each lives beside its record as
// `<artifact id>.<extension>`, some with a `.check`. The record is written last and removed first, so
// a listed artifact always has its complete file.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { sha256File } from '../../shared/node-content-hash.ts';
import { exportFilename } from '../plugins/export-plan.ts';
import { linkOrCopyFile } from '../plugins/project-store-durable.ts';
import { ApiError, type JsonObject } from './contract.ts';
import type { ExportCheck } from './kinds/export-check.ts';
import { recordStore, removeLeftover, removeUnrecordedFiles, type StoredRecord } from './records.ts';

/** A finished file a client can download. */
export interface Artifact extends StoredRecord {
  /** Safe to use as a file name; its extension is also that of the stored file. */
  readonly name: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly jobId: string;
  /** Project revision it was made from. */
  readonly revision: string;
  /** Set when somebody asked to look at the finished file. get_export_check has the details. */
  readonly check?: ExportCheck['status'];
}

/** Leaves room for an extension and a client's `.part` within the usual 255 bytes. */
const MAX_NAME_BYTES = 200;

function parseArtifact(value: JsonObject): Artifact | null {
  const texts = [value.name, value.mediaType, value.sha256, value.jobId, value.revision];
  const numbers = [value.sizeBytes, value.createdAt];
  return texts.every((text) => typeof text === 'string') && numbers.every(Number.isFinite)
    ? value as unknown as Artifact
    : null;
}

export const artifactStore = recordStore<Artifact>('artifacts', parseArtifact);

export function artifactFile({ projectId, id, name }: Pick<Artifact, 'projectId' | 'id' | 'name'>): string {
  return join(artifactStore.directory(projectId), `${id}${extname(name)}`);
}

/** What the check of an export found. Not `.json`, which only records are. */
export function artifactCheckFile({ projectId, id }: Pick<Artifact, 'projectId' | 'id'>): string {
  return join(artifactStore.directory(projectId), `${id}.check`);
}

/** `name` without what does not belong in a file name. */
export function downloadName(name: string, extension: string): string {
  const visible = name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '_').replace(/^[.\s]+/, '');
  const base = exportFilename(visible, extension).slice(0, -extension.length - 1);
  // `stream` drops a character that the limit cuts in half.
  const short = new TextDecoder().decode(Buffer.from(base).subarray(0, MAX_NAME_BYTES), { stream: true });
  return `${short}.${extension}`;
}

/** Takes over `sourcePath`: after this resolves the file belongs to the artifact. */
export async function storeArtifact({ sourcePath, media, check, ...input }: {
  readonly projectId: string;
  readonly jobId: string;
  readonly revision: string;
  readonly sourcePath: string;
  readonly name: string;
  readonly media: { readonly mime: string; readonly ext: string };
  readonly check?: { readonly status: ExportCheck['status']; readonly sourcePath: string };
}): Promise<Artifact> {
  const sha256 = await sha256File(sourcePath);
  const draft = {
    ...input,
    id: randomUUID(),
    name: downloadName(input.name, media.ext),
    mediaType: media.mime,
    sha256,
  };
  const path = artifactFile(draft);
  await mkdir(artifactStore.directory(input.projectId), { recursive: true, mode: 0o700 });
  try {
    // Not a rename: the source stays until the record exists.
    await linkOrCopyFile(sourcePath, path);
    if (check) await linkOrCopyFile(check.sourcePath, artifactCheckFile(draft));
    const artifact: Artifact = { ...draft, ...(check ? { check: check.status } : {}), sizeBytes: (await stat(path)).size, createdAt: Date.now() };
    await artifactStore.write(artifact);
    // Missing if another service started before the record was there: recovery removes such files.
    await stat(path);
    await removeLeftover(sourcePath);
    return artifact;
  } catch (error) {
    await removeArtifact(draft).catch(() => undefined);
    throw error;
  }
}

async function removeArtifact(artifact: Pick<Artifact, 'projectId' | 'id' | 'name'>): Promise<void> {
  await artifactStore.remove(artifact.projectId, artifact.id);
  await removeLeftover(artifactFile(artifact));
  await removeLeftover(artifactCheckFile(artifact));
}

function notFound(artifactId: string): ApiError {
  return new ApiError('not_found', `No artifact ${artifactId} in this project.`);
}

/** Rejects with not_found when the record or its file is gone. */
export async function openArtifact(
  projectId: string,
  artifactId: string,
): Promise<{ readonly artifact: Artifact; readonly path: string }> {
  const artifact = await artifactStore.read(projectId, artifactId);
  if (!artifact) throw notFound(artifactId);
  const path = artifactFile(artifact);
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound(artifactId);
    throw error;
  }
  return { artifact, path };
}

/** Rejects with not_found when nobody asked for one. */
export async function readArtifactCheck(projectId: string, artifactId: string): Promise<ExportCheck> {
  const artifact = await artifactStore.read(projectId, artifactId);
  if (!artifact) throw notFound(artifactId);
  try {
    return JSON.parse(await readFile(artifactCheckFile(artifact), 'utf8')) as ExportCheck;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError('not_found', `Artifact ${artifactId} was exported without a check.`);
    throw error;
  }
}

/** A download that is already running keeps its open file. */
export async function deleteArtifact(projectId: string, artifactId: string): Promise<void> {
  const artifact = await artifactStore.read(projectId, artifactId);
  if (!artifact) throw notFound(artifactId);
  await removeArtifact(artifact);
}

export const recoverArtifacts = () => removeUnrecordedFiles(artifactStore);
