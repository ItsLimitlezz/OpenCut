import { useEffect, useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n/locale';
import { hasOverlay, watchLayer } from './focus/scopes';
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

/** React has drawn, or removed, what a press opened. */
const DRAWN_MS = 100;
/** An open one may close by itself, when its work is done. */
const RECHECK_MS = 500;

/** Is a menu, picker or dialog open that the editor does not know of? Most tell no one, but they open on a press. */
function useForeignOverlay(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const open = hasOverlay();
      setOpen(open);
      if (open) timer = setTimeout(check, RECHECK_MS);
    };
    const look = () => {
      clearTimeout(timer);
      timer = setTimeout(check, DRAWN_MS);
    };
    const unwatch = watchLayer(look);
    window.addEventListener('click', look, true);
    return () => {
      clearTimeout(timer);
      unwatch();
      window.removeEventListener('click', look, true);
    };
  }, []);
  return open;
}

/** What the controller does right now. Follows the user's own button layout. */
export function HintBar({ context, overlay, canEdit }: { context: PadContext; overlay: boolean; canEdit: boolean }) {
  const t = useT();
  const foreign = useForeignOverlay();
  const typing = useSyncExternalStore(subscribeOsk, isOskOpen);
  const { swapSticks } = useSyncExternalStore(subscribePadmap, effectivePadMap);
  return (
    <footer className="hh-hints" aria-hidden="true">
      {(typing ? HINTS.osk : overlay || foreign ? OVERLAY_HINTS : HINTS[context]).map(([actions, label]) => {
        if (!canEdit && actions[0] === 'split') return null;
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
