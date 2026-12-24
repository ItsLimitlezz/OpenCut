import type { CSSProperties } from 'react';
import type { Drag } from '../../components/timeline/timelineUtil';
import { Icon } from '../../components/icons';
import { useT } from '../../i18n/locale';
import { theme } from '../../theme';
import { TOUCH_TARGET } from './handheldTimelineGeometry';

const button: CSSProperties = {
  minWidth: TOUCH_TARGET, height: TOUCH_TARGET, padding: '0 .625rem', display: 'grid', placeItems: 'center',
  border: 'none', borderRadius: '.375rem', background: theme.panelAlt, color: theme.text, fontSize: '.9375rem',
};

/** Touch counterpart of the controller's trim buttons: nudge, commit and cancel. */
export function TrimBar({ drag, ripple, onNudge, onRippleChange, onCommit, onCancel }: {
  drag: Drag;
  ripple: boolean;
  onNudge: (frames: number) => void;
  onRippleChange: (ripple: boolean) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <div data-trim-bar style={{ position: 'absolute', top: 0, right: 0, zIndex: 8, display: 'flex', alignItems: 'center', gap: '.375rem', background: theme.panel }}>
      <output style={{ minWidth: '3rem', textAlign: 'right', fontSize: '.9375rem', fontVariantNumeric: 'tabular-nums', color: theme.textStrong }}>
        {drag.deltaF > 0 ? `+${drag.deltaF}` : drag.deltaF}
      </output>
      <button type="button" style={button} aria-label={t('后退 1 帧')} onClick={() => onNudge(-1)}>−1</button>
      <button type="button" style={button} aria-label={t('前进 1 帧')} onClick={() => onNudge(1)}>+1</button>
      {/* Only the right edge ripples: trimming the start never moves other clips. */}
      {drag.mode === 'trim-right' && (
        <button type="button" aria-pressed={ripple} onClick={() => onRippleChange(!ripple)}
          style={{ ...button, ...(ripple ? { background: theme.accent, color: theme.onAccent } : {}) }}>
          {t('波纹')}
        </button>
      )}
      <button type="button" style={button} aria-label={t('取消')} onClick={onCancel}><Icon name="x" size={20} /></button>
      <button type="button" style={{ ...button, background: theme.accent, color: theme.onAccent }} aria-label={t('完成')} onClick={onCommit}>
        <Icon name="check" size={20} />
      </button>
    </div>
  );
}
