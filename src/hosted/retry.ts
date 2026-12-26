// What a failed call means, and when to try again.
import { t } from '../i18n/locale';
import { OperationError } from './headlessClient';

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
export const LONGEST_RETRY_MS = RETRY_MS.at(-1)!;

/** How long to wait after so many failures in a row. */
export const retryAfter = (failures: number): number => RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;

/** `deleted` is not a code of the server: it says so in the details of not_found. */
export const codeOf = (error: unknown): string => (
  !(error instanceof OperationError) ? 'internal' : error.code === 'not_found' && error.details.deleted ? 'deleted' : error.code);
/** For the person. The server speaks of keys and scopes, and the browser of a failed fetch. */
export function messageOf(error: unknown): string {
  const code = codeOf(error);
  if (code === 'offline') return t('服务器没有响应。请检查网络连接后重试。');
  // It names the files that it refused.
  if (code === 'forbidden' && !(error as OperationError).details.media) return t('你的权限不允许此操作。');
  return error instanceof Error ? error.message : String(error);
}

const TEMPORARY = new Set(['offline', 'unavailable', 'internal', 'project_busy', 'storage_full']);

/** Trying again can help: the connection, the server or its disk were in the way, not the request. */
export const isTemporary = (code: string): boolean => TEMPORARY.has(code);
