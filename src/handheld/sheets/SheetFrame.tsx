import { useRef, type ReactNode } from 'react';
import { Icon } from '../../components/icons';
import { useT } from '../../i18n/locale';
import { useFocusScope } from '../focus/useFocusScope';
import type { SheetId } from './sheets';

interface SheetFrameProps {
  id: SheetId;
  title: string;
  /** Hidden sheets stay mounted; only the open one is shown and takes the focus. */
  open?: boolean;
  /** Controls next to the title. */
  actions?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}

/** A panel beside the viewer: title, a few controls, close. */
export function SheetFrame({ id, title, open = true, actions, onClose, children }: SheetFrameProps) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  useFocusScope(ref, { active: open, restoreKey: `hh-${id}` });
  return (
    <section ref={ref} className="hh-sheet hh-sheet-docked" data-hh-sheet={id} aria-label={title} hidden={!open}>
      <header className="hh-sheet-head">
        <h2>{title}</h2>
        {actions}
      </header>
      <div className="hh-sheet-body">{children}</div>
      {/* Last, so the controller starts on the panel's own first control. */}
      <button type="button" className="hh-icon-button hh-sheet-close" aria-label={t('关闭')} onClick={onClose}><Icon name="x" size={20} /></button>
    </section>
  );
}
