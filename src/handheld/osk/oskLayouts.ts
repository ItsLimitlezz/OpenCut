// Key rows per page. Single characters type themselves; the names are actions.
import type { Locale } from '../../i18n/locale';

export type OskAction = 'shift' | 'backspace' | 'enter' | 'space' | 'page' | 'left' | 'right' | 'close';
export type OskPage = 'letters' | 'cyrillic' | 'symbols' | 'accents';
export interface OskKey { readonly id: string; readonly text?: string; readonly action?: OskAction; readonly width: number }

const PAGES: Readonly<Record<OskPage, readonly string[]>> = {
  letters: ['1234567890', 'qwertyuiop', "asdfghjkl'", 'zxcvbnm,.?'],
  cyrillic: ['1234567890', 'йцукенгшщзх', 'фывапролджэ', 'ячсмитьбюъё'],
  symbols: ['1234567890', '@#$%&*()-+', '/\\|_=[]{}~', ':;"!?.<>^€'],
  accents: ['àáâäãåæçèé', 'êëìíîïñòóô', 'öõøœùúûüýß', '«»¿¡–—…·°£'],
};

/** Letters first. Russian has its own alphabet; Chinese, Korean and Thai still need the system keyboard. */
export const oskPages = (locale: Locale): readonly OskPage[] =>
  (locale === 'ru' ? ['cyrillic', 'letters', 'symbols', 'accents'] : ['letters', 'symbols', 'accents']);

export const nextPage = (pages: readonly OskPage[], page: OskPage): OskPage =>
  pages[(pages.indexOf(page) + 1) % pages.length]!;

const action = (name: OskAction, width: number): OskKey => ({ id: name, action: name, width });

export function oskRows(page: OskPage, shift: boolean): readonly (readonly OskKey[])[] {
  const rows = PAGES[page].map((row) => [...row].map((char): OskKey => {
    // ß has no single capital letter.
    const upper = char.toUpperCase();
    return { id: char, text: shift && upper.length === 1 ? upper : char, width: 1 };
  }));
  return [
    ...rows,
    [action('shift', 1.5), action('page', 1.5), action('space', 3.5), action('left', 1), action('right', 1),
      action('backspace', 1.25), action('enter', 1.25), action('close', 1.25)],
  ];
}

/** The key above or below, matched by where it sits rather than by its index. */
export function keyInNextRow(rows: readonly (readonly OskKey[])[], row: number, column: number, step: 1 | -1): [number, number] {
  const target = rows[row + step];
  if (!target) return [row, column];
  const units = (keys: readonly OskKey[]): number => keys.reduce((sum, key) => sum + key.width, 0);
  const center = (keys: readonly OskKey[], index: number): number =>
    (units(keys.slice(0, index)) + keys[index]!.width / 2) / units(keys);
  const from = center(rows[row]!, column);
  let best = 0;
  target.forEach((_, index) => {
    if (Math.abs(center(target, index) - from) < Math.abs(center(target, best) - from)) best = index;
  });
  return [row + step, best];
}
