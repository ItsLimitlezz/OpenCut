import { useEffect, useState } from 'react';
import { TopBarIconButton } from '../components/TopBarIconButton';
import { useT } from '../i18n/locale';
import { setUiMode } from './uiMode';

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
  return useful ? <TopBarIconButton icon="gamepad" label={t('切换到掌机布局')} onClick={() => setUiMode('handheld')} /> : null;
}
