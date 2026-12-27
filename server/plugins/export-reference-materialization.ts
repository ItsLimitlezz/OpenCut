import { mkdir, rm, symlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { ExportMediaReference } from '../../src/export/exportMediaPlan.ts';
import { isSafeUploadName, uploadNameOfSource } from '../media-dir.ts';

const EXPORT_REFERENCE_DIRECTORY = 'export-references';
const MATERIALIZED_NAME = new RegExp(`^${EXPORT_REFERENCE_DIRECTORY}/[0-9a-f-]{36}/([^/]+)$`);

export interface ExportReferenceMaterialization {
  readonly replacements: ReadonlyMap<string, string>;
  readonly localPaths: readonly string[];
}

/** The file behind an upload name that materializeExportReferences() made: an interrupted export runs again with those. */
export function materializedReference(uploadDirectory: string, name: string): string | null {
  const file = MATERIALIZED_NAME.exec(name)?.[1];
  return file && isSafeUploadName(file) ? join(uploadDirectory, name) : null;
}

async function removeLinks(paths: readonly string[]): Promise<void> {
  await Promise.all(paths.map((path) => rm(path, { recursive: true, force: true })));
}

/**
 * Gives the isolated Remotion bundle a way to each file outside of the uploads, without copying it. Only to the
 * file, because code of the project runs in a render, and it must not read what else is in that folder.
 * The renderer's own server refuses links to files; remotion/linked-media.mjs lets these through.
 */
export async function materializeExportReferences(
  references: readonly ExportMediaReference[],
  uploadDirectory: string,
  resolveReference: (name: string) => string | null,
  signal?: AbortSignal,
): Promise<ExportReferenceMaterialization> {
  const replacements = new Map<string, string>();
  const localPaths: string[] = [];
  const root = join(uploadDirectory, EXPORT_REFERENCE_DIRECTORY);
  try {
    for (const reference of references) {
      signal?.throwIfAborted();
      if (replacements.has(reference.source)) continue;
      const name = uploadNameOfSource(reference.source);
      const source = name ? resolveReference(name) : null;
      if (!source) continue;
      const linkName = randomUUID();
      const linkPath = join(root, linkName);
      localPaths.push(linkPath);
      if (process.platform === 'win32') {
        // Only administrators may link a file there. It is the desktop app, where everything belongs to one person.
        await mkdir(root, { recursive: true });
        await symlink(dirname(source), linkPath, 'junction');
      } else {
        await mkdir(linkPath, { recursive: true });
        await symlink(source, join(linkPath, basename(source)));
      }
      replacements.set(
        reference.source,
        `/media/uploads/${EXPORT_REFERENCE_DIRECTORY}/${linkName}/${encodeURIComponent(basename(source))}`,
      );
    }
    signal?.throwIfAborted();
    return { replacements, localPaths };
  } catch (error) {
    await removeLinks(localPaths);
    throw error;
  }
}
