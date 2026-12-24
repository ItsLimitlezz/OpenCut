// Paths and lists for the file browser. Paths come from the machine that runs
// OpenChatCut, so both separators have to work in one build.
import type { AgentLocalMediaEntry } from '../../../shared/agent-local-media';

export type FileKind = 'all' | 'video' | 'audio' | 'image';
export interface Crumb { readonly label: string; readonly path: string }

const separatorOf = (path: string): '/' | '\\' => (/^[a-zA-Z]:|^\\\\/.test(path) ? '\\' : '/');

/** The folder and everything above it, outermost first. */
export function pathCrumbs(path: string): Crumb[] {
  const separator = separatorOf(path);
  const share = path.startsWith('\\\\') ? '\\\\' : '';
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (separator === '/') {
    return [{ label: '/', path: '/' }, ...parts.map((label, index) => ({ label, path: `/${parts.slice(0, index + 1).join('/')}` }))];
  }
  // `\\server\share` and `C:\` are the outermost folders Windows can open.
  const first = share ? 2 : 1;
  const root = share ? share + parts.slice(0, 2).join('\\') : `${parts[0]}\\`;
  const crumbs = [{ label: share ? root : parts[0]!, path: root }];
  for (let index = first; index < parts.length; index += 1) {
    crumbs.push({ label: parts[index]!, path: share + parts.slice(0, index + 1).join('\\') });
  }
  return crumbs;
}

export const parentPath = (path: string): string | null => pathCrumbs(path).at(-2)?.path ?? null;

/** A home folder on Linux starts with dozens of these, in front of Videos. */
const isHidden = (entry: AgentLocalMediaEntry): boolean => entry.name.startsWith('.');

/** Folders first, then files by name the way people count: clip 2 before clip 10. Hidden ones come last. */
export function arrangeEntries(entries: readonly AgentLocalMediaEntry[], kind: FileKind): AgentLocalMediaEntry[] {
  return entries
    .filter((entry) => kind === 'all' || entry.kind === 'directory' || entry.kind === kind
      // Moving and vector pictures have no filter of their own.
      || (kind === 'image' && (entry.kind === 'gif' || entry.kind === 'svg')))
    .sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory')
      || Number(isHidden(a)) - Number(isHidden(b))
      || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** How the server words that refusal (server/local-path-import.ts): the desktop app hands errors over as text, without their code. */
export const OUTSIDE_ROOTS_TEXT = '该路径不在已添加的本地素材目录中';

/** What to tell the user, as an i18n key, when a folder will not open. Null: show the error itself. */
export function browseProblem({ code, message }: { readonly code?: unknown; readonly message: string }): string | null {
  if (code === 'IMPORT_ROOTS_NOT_CONFIGURED') return '服务器还没有允许访问的文件夹。请设置 AGENT_IMPORT_ROOTS，或改用系统文件选择器。';
  if (code === 'PATH_OUTSIDE_IMPORT_ROOTS' || message.includes(OUTSIDE_ROOTS_TEXT)) return '这个文件夹不在允许访问的范围内。请换一个文件夹，或改用系统文件选择器。';
  return null;
}
