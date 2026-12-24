import type { OskKey } from './oskLayouts';

interface OskHandler {
  onPad: (action: string) => void;
  /** Press the key at a place on the page being shown. */
  onTouch: (row: number, column: number) => OskKey;
}
let handler: OskHandler | null = null;

/** The keyboard on screen takes the pad's `osk-*` actions and the taps on its keys. */
export function registerOsk(next: OskHandler): () => void {
  handler = next;
  return () => { if (handler === next) handler = null; };
}

export function runOskAction(action: string): boolean {
  handler?.onPad(action);
  return handler !== null;
}

export const touchOskKey = (row: number, column: number): OskKey | undefined => handler?.onTouch(row, column);
