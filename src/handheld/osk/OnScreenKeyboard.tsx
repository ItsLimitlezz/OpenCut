import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { getLocale, useT } from '../../i18n/locale';
import { isTextField, type TextField } from '../focus/fields';
import { effectivePadMap, padInputFor, subscribePadmap } from '../gamepad/padmap';
import { padInputLabel } from '../gamepad/padActions';
import { backspace, moveCaret, pressEnter, typeText } from './editText';
import { registerOsk, touchOskKey } from './oskActions';
import { keyInNextRow, nextPage, oskPages, oskRows, type OskAction, type OskKey, type OskPage } from './oskLayouts';
import { closeOsk, oskTarget, openOsk, subscribeOsk } from './oskStore';
import './osk.css';

const HOLD_DELAY_MS = 400;
const HOLD_REPEAT_MS = 60;
const REPEATS: readonly (OskAction | undefined)[] = ['backspace', 'left', 'right', 'space'];

const KEY_FACE: Record<OskAction, { text: string; label: string }> = {
  shift: { text: '⇧', label: '切换大小写' },
  page: { text: '', label: '切换键盘布局' }, // shows the page it switches to
  space: { text: '␣', label: '空格' },
  left: { text: '←', label: '光标左移' },
  right: { text: '→', label: '光标右移' },
  backspace: { text: '⌫', label: '退格' },
  enter: { text: '↵', label: '回车' },
  close: { text: '✕', label: '关闭键盘' },
};
const PAGE_FACE: Record<OskPage, string> = { letters: 'abc', cyrillic: 'абв', symbols: '#+=', accents: 'áñü' };
/** Controller shortcuts printed on their keys. */
const PAD_HINT: Partial<Record<OskAction, string>> = {
  shift: 'osk-shift', page: 'osk-page', space: 'osk-space', left: 'osk-caret-left', right: 'osk-caret-right',
  backspace: 'osk-backspace', enter: 'osk-enter', close: 'osk-close',
};

/** Mounted once; shows itself while a field is being typed into. */
export function OnScreenKeyboard() {
  const field = useSyncExternalStore(subscribeOsk, oskTarget);

  // Touch is taken at the window, and from the start, so that it comes before the
  // editor's own listeners: menus close on any press outside them, and the field
  // being typed into often sits in one.
  useEffect(() => {
    let hold: ReturnType<typeof setTimeout> | undefined;
    // Enter and close remove the keyboard mid-tap; the click must not land on what was behind it.
    let tapping = false;
    const release = (): void => clearTimeout(hold);
    const onKeyboard = (event: Event): event is Event & { target: Element } =>
      event.target instanceof Element && !!event.target.closest('.hh-osk');
    const onDown = (event: PointerEvent): void => {
      tapping = onKeyboard(event);
      if (!onKeyboard(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const place = event.target.closest<HTMLElement>('[data-osk-key]')?.dataset.oskKey;
      if (!place) return;
      const [row, column] = place.split(',').map(Number) as [number, number];
      const key = touchOskKey(row, column);
      release();
      if (!REPEATS.includes(key?.action)) return;
      const repeat = (): void => {
        touchOskKey(row, column);
        hold = setTimeout(repeat, HOLD_REPEAT_MS);
      };
      hold = setTimeout(repeat, HOLD_DELAY_MS);
    };
    // The mouse events that follow a tap would move focus off the field.
    const swallow = (event: MouseEvent): void => {
      // The pad's clicks are synthetic; they are never the end of a tap.
      if (!event.isTrusted || (!tapping && !onKeyboard(event))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    for (const type of ['mousedown', 'click', 'contextmenu'] as const) window.addEventListener(type, swallow, true);
    return () => {
      release();
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      for (const type of ['mousedown', 'click', 'contextmenu'] as const) window.removeEventListener(type, swallow, true);
    };
  }, []);

  return field ? <Keyboard field={field} /> : null;
}

function Keyboard({ field }: { field: TextField }) {
  const t = useT();
  const padMap = useSyncExternalStore(subscribePadmap, effectivePadMap);
  const pages = oskPages(getLocale());
  const [page, setPage] = useState<OskPage>(pages[0]!);
  const [shift, setShift] = useState(false);
  const [at, setCursor] = useState<[number, number]>([1, 0]);
  const rows = oskRows(page, shift);
  // Pages differ in width, so a page switch can leave the cursor past the end.
  const cursor: [number, number] = [at[0], Math.min(at[1], rows[at[0]]!.length - 1)];
  const atTop = useOppositeSide(field);

  const run = (action: OskAction): void => {
    switch (action) {
      case 'shift': return setShift((on) => !on);
      case 'page': return setPage((current) => nextPage(pages, current));
      case 'space': return typeText(field, ' ');
      case 'backspace': return backspace(field);
      case 'left':
      case 'right': return moveCaret(field, action);
      case 'enter':
        setShift(false);
        pressEnter(field, shift);
        // A message that was sent leaves its field empty, and the answer is behind the keyboard.
        setTimeout(() => { if (!field.value) closeOsk(); });
        return;
      case 'close': return closeOsk();
    }
  };
  const press = (key: OskKey): void => {
    if (key.action) return run(key.action);
    typeText(field, key.text!);
    setShift(false);
  };
  const onPad = (action: string): void => {
    const [row, column] = cursor;
    const width = rows[row]!.length;
    switch (action) {
      case 'osk-up': return setCursor(keyInNextRow(rows, row, column, -1));
      case 'osk-down': return setCursor(keyInNextRow(rows, row, column, 1));
      case 'osk-left': return setCursor([row, (column + width - 1) % width]);
      case 'osk-right': return setCursor([row, (column + 1) % width]);
      case 'osk-press': return press(rows[row]![column]!);
      default: {
        const direct = (Object.keys(PAD_HINT) as OskAction[]).find((name) => PAD_HINT[name] === action);
        if (direct) run(direct);
      }
    }
  };

  const onTouch = (row: number, column: number): OskKey => {
    const key = rows[row]![column]!;
    setCursor([row, column]);
    press(key);
    return key;
  };
  useLayoutEffect(() => registerOsk({ onPad, onTouch }));

  // Follow the user to the next field; close when typing is over.
  useEffect(() => {
    const onBlur = (): void => {
      setTimeout(() => {
        if (oskTarget() !== field || document.activeElement === field || !document.hasFocus()) return;
        if (isTextField(document.activeElement)) openOsk(document.activeElement);
        else closeOsk();
      });
    };
    field.addEventListener('blur', onBlur);
    // Removing a field from the page does not always blur it.
    const gone = new MutationObserver(() => { if (!field.isConnected) onBlur(); });
    gone.observe(document.body, { childList: true, subtree: true });
    return () => {
      field.removeEventListener('blur', onBlur);
      gone.disconnect();
    };
  }, [field]);

  return createPortal(
    <div className="hh-osk" data-top={atTop || undefined} aria-label={t('屏幕键盘')} role="group">
      {rows.map((row, r) => (
        <div key={r} className="hh-osk-row">
          {row.map((key, c) => {
            const face = key.action ? KEY_FACE[key.action] : null;
            const pad = key.action ? padInputFor('osk', PAD_HINT[key.action]!) : null;
            const text = key.action === 'page' ? PAGE_FACE[nextPage(pages, page)] : face?.text ?? key.text;
            return (
              <button key={key.id} type="button" tabIndex={-1} data-osk-key={`${r},${c}`}
                className="hh-osk-key" aria-label={face ? t(face.label) : key.text}
                aria-pressed={key.action === 'shift' ? shift : undefined}
                data-cursor={(cursor[0] === r && cursor[1] === c) || undefined}
                style={{ '--hh-osk-width': key.width } as CSSProperties}>
                {text}
                {pad && <kbd>{padInputLabel(pad, padMap.swapSticks)}</kbd>}
              </button>
            );
          })}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** Sit on the half of the screen the field is not in, so what is typed stays visible. */
function useOppositeSide(field: TextField): boolean {
  const [atTop, setAtTop] = useState(false);
  useLayoutEffect(() => {
    field.scrollIntoView({ block: 'nearest' });
    const rect = field.getBoundingClientRect();
    setAtTop((rect.top + rect.bottom) / 2 > innerHeight / 2);
  }, [field]);
  return atTop;
}
