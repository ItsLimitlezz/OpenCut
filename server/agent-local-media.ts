import { opendir, stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import {
  AGENT_LOCAL_MEDIA_MAX_ENTRIES,
  isAgentLocalMediaRequest,
  type AgentLocalMediaEntry,
  type AgentLocalMediaRequest,
  type AgentLocalMediaResult,
} from '../shared/agent-local-media.ts';
import { approvals } from './approved-folders.ts';
import { authorizedRoots, defaultMediaDirectory, resolveAgentMediaPath } from './local-path-import.ts';
import { directoryMediaKind } from './directory-watch-import.ts';

export async function browseLocalMedia(request: unknown): Promise<AgentLocalMediaResult> {
  if (!isAgentLocalMediaRequest(request)) throw new Error('invalid local media browse request');
  // Several folders without anything in common, so that the list of them is where to start.
  if (request.path === undefined && approvals().length) {
    const roots = authorizedRoots().map((path) => ({ path, name: basename(path), kind: 'directory' as const }));
    const offset = request.offset ?? 0;
    const end = offset + (request.limit ?? 100);
    return { path: '', entries: roots.slice(offset, end), nextOffset: end < roots.length ? end : null, truncated: false, errors: [] };
  }
  return listLocalMedia({ ...request, path: request.path ?? defaultMediaDirectory() });
}

/** Media files and folders under `path`, which must be inside `roots` (default: AGENT_IMPORT_ROOTS). */
export async function listLocalMedia(
  request: AgentLocalMediaRequest & { readonly path: string },
  roots?: readonly string[],
): Promise<AgentLocalMediaResult> {
  const root = await resolveAgentMediaPath(request.path, roots);
  const query = (request.query ?? '').toLocaleLowerCase();
  const found: Array<Pick<AgentLocalMediaEntry, 'path' | 'name' | 'kind'>> = [];
  const errors: Array<{ path: string; error: string }> = [];
  const queue = [{ path: root, depth: 0 }];
  let scanned = 0;
  let truncated = false;
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    try {
      // Re-check explicit roots before opening each directory.
      const directory = await resolveAgentMediaPath(current.path, roots);
      const handle = await opendir(directory);
      for await (const entry of handle) {
        if (++scanned > AGENT_LOCAL_MEDIA_MAX_ENTRIES) { truncated = true; break; }
        if (entry.isSymbolicLink()) continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory() && request.recursive) {
          if (current.depth < 12) queue.push({ path, depth: current.depth + 1 });
          else truncated = true;
        }
        const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? directoryMediaKind(entry.name) : undefined;
        if (!kind || (request.kind && kind !== request.kind)
          || !relative(root, path).toLocaleLowerCase().includes(query)) continue;
        found.push({ path, name: entry.name, kind });
      }
    } catch (error) {
      if (index === 0) throw error;
      errors.push({ path: current.path, error: error instanceof Error ? error.message : String(error) });
    }
    if (scanned > AGENT_LOCAL_MEDIA_MAX_ENTRIES) break;
  }
  found.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const offset = request.offset ?? 0;
  const end = offset + (request.limit ?? 100);
  // Only the page is looked up: that is what takes time in a large folder.
  const entries: AgentLocalMediaEntry[] = [];
  for (const entry of found.slice(offset, end)) {
    try {
      const info = await stat(await resolveAgentMediaPath(entry.path, roots));
      entries.push({ ...entry, ...(entry.kind === 'directory' ? {} : { size: info.size, modifiedAt: info.mtimeMs }) });
    } catch (error) {
      errors.push({ path: entry.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { path: root, entries, nextOffset: end < found.length ? end : null, truncated, errors: errors.slice(0, 50) };
}
