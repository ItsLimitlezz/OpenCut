import type { IconName } from '../../components/icons';
import { mayUseProviders } from '../../hosted/availability';

export type SheetId =
  | 'media' | 'transcript' | 'captions' | 'library' | 'inspector' | 'mixer'
  | 'agent' | 'export' | 'timeline' | 'menu';

export interface SheetTab {
  readonly id: SheetId;
  /** i18n key. */
  readonly label: string;
  readonly icon: IconName;
}

/** The top bar, left to right. LB and RB walk the panels in this order. */
export const SHEET_TABS = ([
  { id: 'media', label: '素材', icon: 'film' },
  { id: 'transcript', label: '文字稿', icon: 'text' },
  { id: 'captions', label: '字幕', icon: 'captions' },
  { id: 'library', label: '资源库', icon: 'grid' },
  { id: 'inspector', label: '属性', icon: 'sliders' },
  { id: 'mixer', label: '混音', icon: 'volume' },
  { id: 'agent', label: 'Agent', icon: 'sparkles' },
] as readonly SheetTab[]).filter(({ id }) => id !== 'agent' || mayUseProviders());

const LIBRARY_SHEETS: readonly SheetId[] = ['media', 'transcript', 'captions', 'library'];
/** These four are tabs of one LibraryPanel. */
export const isLibrarySheet = (sheet: SheetId | null): boolean => sheet !== null && LIBRARY_SHEETS.includes(sheet);

/** Panels sit beside the viewer; the menu and the full timeline take its space instead. */
export const isDockedSheet = (sheet: SheetId | null): boolean => SHEET_TABS.some((tab) => tab.id === sheet);

/** The panel `step` places along, starting over at the ends. */
export function neighbourSheet(sheet: SheetId | null, step: 1 | -1): SheetId {
  const index = SHEET_TABS.findIndex((tab) => tab.id === sheet);
  if (index < 0) return SHEET_TABS[step === 1 ? 0 : SHEET_TABS.length - 1]!.id;
  return SHEET_TABS[(index + step + SHEET_TABS.length) % SHEET_TABS.length]!.id;
}
