import { useEffect, useState } from 'react';
import { TopBarIconButton } from '../components/TopBarIconButton';
import { useT } from '../i18n/locale';
import { quitWhenSaved, switchLayout } from './leave';

/** Desktop top bar: the way into the handheld layout. Only on machines it is for: with a touch screen or a controller. */
export function HandheldSwitch() {
  const t = useT();
  const [useful, setUseful] = useState(() => navigator.maxTouchPoints > 0);
  useEffect(() => {
    if (useful) return;
    const show = () => setUseful(true);
    // The browser announces a controller once, which may have been on the project list.
    if (navigator.getGamepads().some(Boolean)) show();
    window.addEventListener('gamepadconnected', show);
    return () => window.removeEventListener('gamepadconnected', show);
  }, [useful]);
  return useful ? <TopBarIconButton icon="gamepad" label={t('切换到掌机布局')} onClick={() => switchLayout('handheld')} /> : null;
}

/** Project list in the handheld layout, which has no menu of its own: the way back to the desktop layout and out of the app. */
export function HandheldExits() {
  const t = useT();
  return (
    <>
      <TopBarIconButton icon="layoutPanel" label={t('切换到桌面布局')} onClick={() => switchLayout('desktop')} />
      {quitWhenSaved && <TopBarIconButton icon="x" label={t('退出 OpenChatCut')} onClick={quitWhenSaved} />}
    </>
  );
}
