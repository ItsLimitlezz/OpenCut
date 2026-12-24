// What a failed call means, and when to try again.
import { OperationError } from './headlessClient';

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
export const LONGEST_RETRY_MS = RETRY_MS.at(-1)!;

/** How long to wait after so many failures in a row. */
export const retryAfter = (failures: number): number => RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;

export const codeOf = (error: unknown): string => (error instanceof OperationError ? error.code : 'internal');
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const TEMPORARY = new Set(['offline', 'unavailable', 'internal', 'project_busy', 'storage_full']);

/** Trying again can help: the connection, the server or its disk were in the way, not the request. */
export const isTemporary = (code: string): boolean => TEMPORARY.has(code);
