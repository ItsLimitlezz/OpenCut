import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../../i18n/locale';
import { PAD_ACTIONS, isPadAxis, padInputLabel, type PadAction, type PadContext } from './padActions';
import {
  effectivePadMap, getPadPreset, isPadCustomized, padInputFor, resetPadBindings, setPadBinding, setPadPreset, subscribePadmap,
} from './padmap';
import { captureNextButton } from './useGamepad';
import './pad-remap.css';

const SECTIONS: readonly { context: PadContext; label: string }[] = [
  { context: 'main', label: '时间线' },
  { context: 'sheet', label: '面板' },
  { context: 'trim', label: '修剪' },
  { context: 'osk', label: '屏幕键盘' },
];

/** Controller settings: the left-handed layout and one button per action. Goes inside a handheld sheet. */
export function PadRemapPanel() {
  const t = useT();
  const map = useSyncExternalStore(subscribePadmap, effectivePadMap);
  const [waiting, setWaiting] = useState<PadAction | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  const rebind = (action: PadAction): void => {
    cancel.current?.();
    if (waiting === action) {
      cancel.current = null;
      return setWaiting(null);
    }
    setWaiting(action);
    cancel.current = captureNextButton((button) => {
      cancel.current = null;
      setWaiting(null);
      setPadBinding(action, button);
    });
  };

  const leftHanded = getPadPreset() === 'left';
  return (
    <div className="hh-remap">
      <div className="hh-remap-tools">
        <button type="button" aria-pressed={leftHanded} onClick={() => setPadPreset(leftHanded ? 'default' : 'left')}>
          {t('左手布局')}
        </button>
        <button type="button" disabled={!isPadCustomized()} onClick={resetPadBindings}>{t('恢复默认按键')}</button>
      </div>
      <p>{t('选择一项操作，再按下要使用的手柄按键。原来使用该按键的操作会换到旧按键上。')}</p>
      {SECTIONS.map(({ context, label }) => (
        <section key={context}>
          <h3>{t(label)}</h3>
          {PAD_ACTIONS.filter((action) => action.context === context && !isPadAxis(action.input)).map((action) => (
            <button key={action.action} type="button" className="hh-remap-row" aria-pressed={waiting === action}
              onClick={() => rebind(action)}>
              <span>{t(action.label)}</span>
              <kbd>{waiting === action ? t('请按键…') : padInputLabel(padInputFor(context, action.action)!, map.swapSticks)}</kbd>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}
