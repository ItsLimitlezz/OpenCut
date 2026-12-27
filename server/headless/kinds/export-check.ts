// The quality check of a finished video, as the desktop app does it after an export: black and frozen
// pictures, silence, size and length, captions near the edge, and pictures of the cuts.
import type { ExportQaReport } from '../../../src/export/quality.ts';

/** Kept beside the artifact. */
export interface ExportCheck {
  /** `error`: the check itself did not work, which says nothing about the video. */
  readonly status: 'passed' | 'issues' | 'error';
  readonly attempts: number;
  readonly report?: ExportQaReport;
  /** The pictures before and after the first cuts, in one. */
  readonly evidence?: { readonly mediaType: string; readonly base64: string };
  readonly message?: string;
}
