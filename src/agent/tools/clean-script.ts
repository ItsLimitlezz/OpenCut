// The rules of clean_script, without anything of the browser: the editor and the headless
// service read the same arguments and shorten the same pauses.
import type { Action } from '../../editor/reduce';
import type { TimelineItem } from '../../editor/types';
import { buildSilenceGapCaps, parseCleanOnly, parseSilenceRule, type SilenceRule } from '../../transcript/clean';
import { fillerIndices } from '../../transcript/edit';

export interface CleanSettings {
  /** False for the older arguments removeFillers and maxPauseSeconds. */
  readonly typed: boolean;
  readonly selection: { readonly fillers: boolean; readonly silence: boolean };
  readonly silenceRule?: SilenceRule;
  /** Longest pause, from maxPauseSeconds. */
  readonly silenceFrames?: number;
  readonly cutPadFrames?: number;
}

/** Throws an error for the caller if an argument is not understood. */
export function cleanSettings(args: Readonly<Record<string, unknown>>, fps: number): CleanSettings {
  const typed = args.only != null || args.silence != null || args.longSilence != null;
  const selection = typed
    ? parseCleanOnly(args.only)
    : { fillers: args.removeFillers !== false, silence: typeof args.maxPauseSeconds === 'number' };
  let silenceRule = parseSilenceRule(args.silence);
  if (selection.silence && !silenceRule && typed) {
    const thresholdMs = typeof args.longSilence === 'number' && Number.isFinite(args.longSilence)
      ? Math.max(0, Math.round(args.longSilence))
      : 3000;
    silenceRule = { mode: 'long', thresholdMs, targetMs: 200 };
  }
  return {
    typed,
    selection,
    silenceRule,
    silenceFrames: typeof args.maxPauseSeconds === 'number'
      ? Math.max(1, Math.round(args.maxPauseSeconds * fps))
      : undefined,
    cutPadFrames: typeof args.cutPadMs === 'number'
      ? Math.max(0, Math.round((Math.min(500, Math.max(0, args.cutPadMs)) / 1000) * fps))
      : undefined,
  };
}

/** What cleaning does to one transcribed clip, as edits of its words. */
export function cleanActions(it: TimelineItem, settings: CleanSettings, fps: number): Action[] {
  const { typed, selection: { fillers: removeFillers, silence }, silenceRule, silenceFrames, cutPadFrames } = settings;
  if (silence && silenceRule) {
    return [{
      type: 'cleanScript',
      id: it.id,
      removeFillers,
      gapCapsMs: buildSilenceGapCaps(it.transcript!, silenceRule, {
        silenceFrames: it.silenceFrames,
        gapCapsMs: it.gapCapsMs,
        fps,
      }),
      replaceGapCaps: true,
      cutPadFrames,
    }];
  }
  if (!typed) return [{ type: 'cleanScript', id: it.id, silenceFrames, removeFillers, cutPadFrames }];
  // When only changing the breathing port, keep the existing compression settings of the clip as they are, so they won't be cleared by cleanScript.
  if (cutPadFrames !== undefined) {
    return [{ type: 'cleanScript', id: it.id, removeFillers, cutPadFrames, silenceFrames: it.silenceFrames }];
  }
  const fillers = removeFillers ? fillerIndices(it.transcript!) : [];
  return fillers.length ? [{ type: 'deleteWords', id: it.id, idxs: fillers }] : [];
}
