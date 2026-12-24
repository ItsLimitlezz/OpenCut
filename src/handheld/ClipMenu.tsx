import { useEffect, useRef, useState } from 'react';
import { emitSelectionRef, itemRef } from '../agent/selection-refs';
import { ClipContextMenu, type FxClip } from '../components/timeline/ClipContextMenu';
import type { TimelineProps } from '../components/timeline/timelineTypes';
import { useTimelineMediaActions } from '../components/timeline/useTimelineMediaActions';
import { selectedIdsOf } from '../editor/types';
import { useT } from '../i18n/locale';
import { Icon } from '../components/icons';
import { FocusLayer } from './FocusLayer';

interface ClipMenuProps {
  timeline: TimelineProps;
  /** Where to open for the selected clip; null while closed. */
  at: { x: number; y: number } | null;
  onClose: () => void;
  /** The clip went to the agent's message box, so that has to be on screen. */
  onAddedToChat: () => void;
}

/** The desktop's clip menu for the selected clip. Stays mounted: a render or relink outlives the menu. */
export function ClipMenu({ timeline, at, onClose, onAddedToChat }: ClipMenuProps) {
  const t = useT();
  const { state, commands, shortcutApiRef, playerRef, onReviewItem } = timeline;
  const liveStateRef = useRef(state);
  liveStateRef.current = state;
  const [fxClip, setFxClip] = useState<FxClip | null>(null);
  const media = useTimelineMediaActions({ state, commands, liveStateRef, placeMode: 'overwrite', t });
  const item = at && state.items.find((candidate) => candidate.id === state.selectedId);
  // The clip can go while its menu is open, for example when the agent deletes it.
  useEffect(() => { if (at && !item) onClose(); });
  return (
    <>
      {item && (
        <FocusLayer>
          <ClipContextMenu item={item} x={at.x} y={at.y} playhead={shortcutApiRef?.current?.getPlayhead() ?? item.startFrame}
            commands={commands} timeline={state} selectedIds={selectedIdsOf(state)}
            transitions={(state.transitions ?? []).filter((entry) => entry.incomingItemId === item.id || entry.outgoingItemId === item.id)}
            fxClip={fxClip} onCopyFx={setFxClip} onClose={onClose}
            onExportMg={(target) => { void media.exportMg(target); }}
            onConvertToVideo={(target) => { void media.convertToVideo(target); }}
            onAddComment={(target, frame, clientX, clientY) => {
              playerRef.current?.seekTo(frame);
              onReviewItem?.({ itemId: target.id, frame, clientX, clientY });
            }}
            onAddToChat={(items) => {
              for (const target of items) emitSelectionRef(itemRef(target, state));
              onAddedToChat();
            }}
            onRelinkFile={(target) => {
              // The replacement has to be of the same kind, so the file browser offers nothing else.
              media.relinkInputRef.current!.accept = target.kind === 'video' || target.kind === 'audio' ? `${target.kind}/*` : 'image/*';
              media.beginRelink(target);
            }} />
        </FocusLayer>
      )}
      <input ref={media.relinkInputRef} type="file" data-media-import hidden
        onChange={(event) => { void media.relinkFile(event.currentTarget.files); }} />
      {media.clipJob && (
        <div className="hh-job" role="status" data-error={media.clipJob.error || undefined}>
          <span>{media.clipJob.msg}</span>
          {media.clipJob.error && (
            <button type="button" className="hh-icon-button" aria-label={t('关闭')} onClick={() => media.setClipJob(null)}><Icon name="x" size={18} /></button>
          )}
        </div>
      )}
    </>
  );
}
