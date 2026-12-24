import type { TimelineItem, TrackId } from '../editor/types';
import { findCaptionPreviewTarget } from './captionPreviewTarget';
import { captionSelectionRef, type CaptionSelectionRef } from './captionSelection';
import type { CaptionPage, CaptionsData } from './types';
import type { ManualCueTarget } from './useCaptionCueGestures';

/** The editable manual cue behind a displayed page, when the page is exactly one such cue. */
export function manualCueForPage(
  page: CaptionPage,
  targets: ReadonlyMap<string, ManualCueTarget>,
): ManualCueTarget | undefined {
  return page.words.length === 1 && page.words[0]?.id ? targets.get(page.words[0].id) : undefined;
}

/** What selecting a displayed caption page selects: its manual cue, or the generated page. */
export function captionPageSelection(
  page: CaptionPage,
  trackId: TrackId,
  captions: CaptionsData | null,
  items: TimelineItem[],
  fps: number,
  targets: ReadonlyMap<string, ManualCueTarget>,
): CaptionSelectionRef | null {
  const target = manualCueForPage(page, targets);
  const cueId = page.words[0]?.id;
  if (target && cueId) return { trackId, kind: 'manual', laneId: target.laneId, cueId };
  const previewTarget = captions
    ? findCaptionPreviewTarget(captions, items, fps, (page.start + page.end) / 2)
    : null;
  return previewTarget ? captionSelectionRef(trackId, previewTarget) : null;
}
