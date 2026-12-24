import { useSyncExternalStore } from 'react';
import { useT } from '../i18n/locale';
import { padInputLabel, type PadContext } from './gamepad/padActions';
import { effectivePadMap, padInputFor, subscribePadmap } from './gamepad/padmap';
import { isOskOpen, subscribeOsk } from './osk/oskStore';

type Hint = readonly [actions: readonly string[], label: string];

/** A dialog, the file browser or a small menu is on top: only these buttons reach it. */
const OVERLAY_HINTS: readonly Hint[] = [[['accept'], '选择'], [['back'], '返回'], [['scroll'], '滚动'], [['play-pause'], '播放/暂停']];
const HINTS: Record<PadContext, readonly Hint[]> = {
  main: [
    [['accept'], '选择'], [['play-pause'], '播放/暂停'], [['split'], '切分'], [['jog'], '移动播放头'],
    [['shuttle'], '快速播放'], [['seek-back', 'seek-fwd'], '逐帧'], [['zoom'], '缩放'],
    [['quick-menu'], '快捷菜单'], [['all-actions'], '所有操作'],
  ],
  sheet: [
    [['accept'], '选择'], [['back'], '返回'], [['sheet-prev', 'sheet-next'], '切换面板'], [['scroll'], '滚动'],
    [['play-pause'], '播放/暂停'], [['quick-menu'], '快捷菜单'], [['all-actions'], '所有操作'],
  ],
  trim: [
    [['trim-back', 'trim-fwd'], '修剪一帧'], [['trim-commit'], '应用'], [['trim-cancel'], '取消'],
    [['play-pause'], '播放/暂停'], [['zoom'], '缩放'],
  ],
  // The keyboard prints its buttons on its keys.
  osk: [],
};

/** What the controller does right now. Follows the user's own button layout. */
export function HintBar({ context, overlay }: { context: PadContext; overlay: boolean }) {
  const t = useT();
  const typing = useSyncExternalStore(subscribeOsk, isOskOpen);
  const { swapSticks } = useSyncExternalStore(subscribePadmap, effectivePadMap);
  return (
    <footer className="hh-hints" aria-hidden="true">
      {(typing ? HINTS.osk : overlay ? OVERLAY_HINTS : HINTS[context]).map(([actions, label]) => {
        const inputs = actions.flatMap((action) => padInputFor(context, action) ?? []);
        return inputs.length > 0 && (
          <span key={label} className="hh-hint">
            {inputs.map((input) => <kbd key={input} data-input={input}>{padInputLabel(input, swapSticks)}</kbd>)}
            {t(label)}
          </span>
        );
      })}
    </footer>
  );
}
