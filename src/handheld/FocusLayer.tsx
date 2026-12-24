import { useRef, type ReactNode } from 'react';
import { useFocusScope } from './focus/useFocusScope';

/** Around one of the desktop's dialogs or menus: it takes the controller's focus once its code has loaded, and gives it back. */
export function FocusLayer({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusScope(ref, { active: true });
  return <div ref={ref} className={className} style={{ display: 'contents' }}>{children}</div>;
}
