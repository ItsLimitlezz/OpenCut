// Everything the editor can do, as one searchable list: the shortcut catalog
// plus the actions that never had a shortcut.
import { localizedCatalogText, t, type Locale } from '../../i18n/locale';
import { invokeAction } from '../../shortcuts/actionRegistry';
import { SHORTCUT_CATALOG, SHORTCUT_GROUPS } from '../../shortcuts/catalog';

export interface MenuAction {
  readonly id: string;
  /** Already in the user's language. */
  readonly label: string;
  /** Searched as well, so English terms work in every language. */
  readonly english: string;
  run(): void;
}

export interface MenuSection {
  readonly id: string;
  readonly label: string;
  readonly actions: readonly MenuAction[];
}

/** These change the project, like the whole edit group. */
const CHANGES_MARKERS = new Set(['marker-add', 'marker-shortcut-add-and-open', 'marker-modify-at-playhead', 'marker-delete-at-playhead']);
/** Listed in the project section instead, next to the other windows. */
const ELSEWHERE = new Set(['keyboard-shortcuts', 'save-version', 'ask-ai']);
const invoke = (id: string, shift = false) => () => { invokeAction(id, { shift, alt: false, mod: false }, 'menu'); };

/** Bound actions the catalog leaves out. Labels are i18n keys. */
const EXTRA: Readonly<Record<string, readonly { id: string; label: string; english: string; run: () => void }[]>> = {
  edit: [
    { id: 'ripple-delete', label: '波纹删除', english: 'Ripple delete', run: invoke('delete', true) },
    { id: 'interaction-mode-rate-stretch', label: '变速拉伸模式', english: 'Rate stretch edit mode', run: invoke('interaction-mode-rate-stretch') },
    { id: 'nudge-left-5', label: '左移 5 帧', english: 'Nudge left 5 frames', run: invoke('nudge-left', true) },
    { id: 'nudge-right-5', label: '右移 5 帧', english: 'Nudge right 5 frames', run: invoke('nudge-right', true) },
  ],
};
/** The catalog names both step sizes of one key; here they are two entries. */
const RELABELLED: Readonly<Record<string, { label: string; english: string }>> = {
  'nudge-left': { label: '左移 1 帧', english: 'Nudge left 1 frame' },
  'nudge-right': { label: '右移 1 帧', english: 'Nudge right 1 frame' },
};

export function editorMenuSections(locale: Locale, canEdit = true): MenuSection[] {
  const offers = (id: string) => !ELSEWHERE.has(id) && (canEdit || !CHANGES_MARKERS.has(id));
  return SHORTCUT_GROUPS.filter(({ id }) => canEdit || id !== 'edit').map((group) => ({
    id: group.id,
    label: localizedCatalogText(group.label, group.labelZh, locale),
    actions: [
      ...SHORTCUT_CATALOG.filter((action) => action.group === group.id && offers(action.id)).map((action) => {
        const renamed = RELABELLED[action.id];
        return {
          id: action.id,
          label: renamed ? t(renamed.label) : localizedCatalogText(action.label, action.labelZh, locale),
          english: renamed?.english ?? action.label,
          run: invoke(action.id),
        };
      }),
      ...(EXTRA[group.id] ?? []).map((action) => ({ ...action, label: t(action.label) })),
    ],
  })).filter((section) => section.actions.length > 0);
}

/** Every word has to appear in the name; names that start with the query come first. */
export function searchActions(actions: readonly MenuAction[], query: string): MenuAction[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...actions];
  const start = words.join(' ');
  return actions
    .map((action) => ({ action, names: [action.label.toLocaleLowerCase(), action.english.toLocaleLowerCase()] }))
    .filter(({ names }) => words.every((word) => names.some((name) => name.includes(word))))
    .sort((a, b) => Number(b.names.some((name) => name.startsWith(start))) - Number(a.names.some((name) => name.startsWith(start))))
    .map(({ action }) => action);
}
