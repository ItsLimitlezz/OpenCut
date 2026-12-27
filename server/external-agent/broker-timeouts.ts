// Per-tool timeouts and terminal-message formatting, split out of broker.ts to
// respect the 500-line source ceiling.
export const DEFAULT_TIMEOUT_MS = 180_000;
/** The import route ends the download of a video after half an hour. */
export const MAX_TIMEOUT_MS = 31 * 60_000;

/**
 * Per-tool budget for one editor call. Session-management calls are cheap, so
 * they fail fast instead of making an agent wait minutes to learn the editor is
 * busy; imports and renders get room to finish on large media.
 */
export function externalToolTimeoutMs(name: string): number {
  if (/^(begin|get|list|discard|recover)_edit_sessions?$/.test(name)) return 30_000;
  // They also take the page of a video, which can be hundreds of megabytes.
  if (/^download_media$|^push_asset$|^import_url_asset$/.test(name)) return MAX_TIMEOUT_MS;
  if (/^import_/.test(name)) return 300_000;
  // Above the editor's own render-still budget (max 240s) so the editor reports
  // its specific timeout instead of the broker cutting the call first.
  if (/^view_.*_frames$/.test(name)) return 270_000;
  return DEFAULT_TIMEOUT_MS;
}

export function terminalMessage(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const encoded = JSON.stringify(value);
    if (encoded !== undefined) return encoded;
  } catch {
    // Fall through to a representation that cannot strand the promise.
  }
  return String(value);
}
