import { SourceFrame } from '../components/SlipTwoUpPreview';
import type { Drag } from '../components/timeline/timelineUtil';
import { sourceFrameAt } from '../editor/sourceLimit';
import type { TimelineState } from '../editor/types';
import { useT } from '../i18n/locale';

/** The frame the clip would start or end on, while the viewer still shows the uncut timeline. */
export function TrimPreview({ drag, state }: { drag: Drag; state: TimelineState }) {
  const t = useT();
  const item = state.items.find((candidate) => candidate.id === drag.id);
  if (!item?.src || item.kind !== 'video') return null;
  const atStart = drag.mode === 'trim-left';
  const edge = atStart ? drag.deltaF : drag.baseDur + drag.deltaF - 1;
  return (
    <aside className="cc-slip-two-up hh-trim-preview" aria-label={t('修剪预览')}>
      <SourceFrame src={item.src} frame={Math.round(sourceFrameAt(item, edge))} fps={state.fps} audio={false}
        label={t(atStart ? '新的开头' : '新的结尾')} />
    </aside>
  );
}
