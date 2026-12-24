import { useRef } from 'react';
import { Icon } from '../../components/icons';
import { Timeline } from '../../components/timeline/Timeline';
import { TimelineTabs } from '../../components/timeline/TimelineTabs';
import type { EditorWorkspaceViewProps } from '../../editor/EditorWorkspaceView';
import { useT } from '../../i18n/locale';
import { useFocusScope } from '../focus/useFocusScope';

interface TimelineSheetProps {
  workspace: EditorWorkspaceViewProps;
  onClose: () => void;
}

/** The desktop timeline, for what the handheld one leaves out: track menus, sequences, voiceover, slip. */
export function TimelineSheet({ workspace, onClose }: TimelineSheetProps) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  useFocusScope(ref, { active: true, restoreKey: 'hh-timeline' });
  return (
    <section ref={ref} className="hh-sheet hh-sheet-timeline" data-hh-sheet="timeline" aria-label={t('完整时间线')}>
      <div className="hh-timeline-tabs">
        <h2>{t('完整时间线')}</h2>
        <TimelineTabs {...workspace.timelineTabs} />
        <button type="button" className="hh-icon-button" aria-label={t('关闭')} onClick={onClose}><Icon name="x" size={20} /></button>
      </div>
      <Timeline {...workspace.timeline} />
    </section>
  );
}
