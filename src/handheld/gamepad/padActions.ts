// Every controller action with its default control. Ids that exist in the
// action registry (play-pause, split, seek-*) can go straight to invokeAction;
// the rest belong to the handheld shell, its timeline and the focus system.
import type { PadAxis, PadButton } from './stepPad';

export type PadContext = 'main' | 'sheet' | 'trim' | 'osk';
export type PadInput = PadButton | PadAxis;

export interface PadAction {
  readonly context: PadContext;
  readonly action: string;
  readonly input: PadInput;
  /** i18n key. */
  readonly label: string;
  /** Holding the button repeats it. Everything else acts once per press. */
  readonly repeat?: boolean;
}

const FOCUS: readonly Omit<PadAction, 'context'>[] = [
  { action: 'focus-up', input: 'up', label: '向上移动焦点', repeat: true },
  { action: 'focus-down', input: 'down', label: '向下移动焦点', repeat: true },
  { action: 'focus-left', input: 'left', label: '向左移动焦点', repeat: true },
  { action: 'focus-right', input: 'right', label: '向右移动焦点', repeat: true },
  { action: 'accept', input: 'a', label: '选择' },
  { action: 'back', input: 'b', label: '返回' },
  { action: 'context-menu', input: 'rs', label: '打开右键菜单' },
  { action: 'play-pause', input: 'x', label: '播放/暂停' },
  { action: 'quick-menu', input: 'view', label: '快捷菜单' },
  { action: 'all-actions', input: 'menu', label: '所有操作' },
  { action: 'jog', input: 'jog', label: '拖动播放头' },
  { action: 'shuttle', input: 'shuttle', label: '变速播放' },
];

const inContext = (context: PadContext, actions: readonly Omit<PadAction, 'context'>[]): PadAction[] =>
  actions.map((action) => ({ ...action, context }));

export const PAD_ACTIONS: readonly PadAction[] = [
  ...inContext('main', [
    ...FOCUS,
    { action: 'split', input: 'y', label: '切分' },
    { action: 'seek-back', input: 'lb', label: '后退一帧', repeat: true },
    { action: 'seek-fwd', input: 'rb', label: '前进一帧', repeat: true },
    { action: 'zoom', input: 'zoom', label: '缩放时间线' },
    { action: 'tracks', input: 'tracks', label: '滚动轨道' },
  ]),
  ...inContext('sheet', [
    ...FOCUS,
    { action: 'sheet-prev', input: 'lb', label: '上一个面板' },
    { action: 'sheet-next', input: 'rb', label: '下一个面板' },
    { action: 'scroll', input: 'tracks', label: '滚动' },
  ]),
  ...inContext('trim', [
    { action: 'trim-commit', input: 'a', label: '应用修剪' },
    { action: 'trim-cancel', input: 'b', label: '取消修剪' },
    { action: 'trim-back', input: 'lb', label: '向左修剪一帧', repeat: true },
    { action: 'trim-fwd', input: 'rb', label: '向右修剪一帧', repeat: true },
    { action: 'play-pause', input: 'x', label: '播放/暂停' },
    { action: 'zoom', input: 'zoom', label: '缩放时间线' },
    { action: 'tracks', input: 'tracks', label: '滚动轨道' },
  ]),
  ...inContext('osk', [
    { action: 'osk-up', input: 'up', label: '向上移动焦点', repeat: true },
    { action: 'osk-down', input: 'down', label: '向下移动焦点', repeat: true },
    { action: 'osk-left', input: 'left', label: '向左移动焦点', repeat: true },
    { action: 'osk-right', input: 'right', label: '向右移动焦点', repeat: true },
    { action: 'osk-press', input: 'a', label: '输入所选按键' },
    { action: 'osk-close', input: 'b', label: '关闭键盘' },
    { action: 'osk-backspace', input: 'x', label: '退格', repeat: true },
    { action: 'osk-space', input: 'y', label: '空格', repeat: true },
    { action: 'osk-caret-left', input: 'lb', label: '光标左移', repeat: true },
    { action: 'osk-caret-right', input: 'rb', label: '光标右移', repeat: true },
    { action: 'osk-shift', input: 'ls', label: '切换大小写' },
    { action: 'osk-page', input: 'view', label: '切换键盘布局' },
    { action: 'osk-enter', input: 'menu', label: '回车' },
  ]),
];

const INPUT_LABELS: Readonly<Record<PadInput, string>> = {
  a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'LB', rb: 'RB', view: 'View', menu: 'Menu',
  ls: 'L3', rs: 'R3', up: '↑', down: '↓', left: '←', right: '→',
  jog: 'LS ↔', zoom: 'RS ↔', tracks: 'RS ↕', shuttle: 'LT / RT',
};

/** The name printed on the pad, for hints and the remapping list. */
export function padInputLabel(input: PadInput, swapSticks = false): string {
  const label = INPUT_LABELS[input];
  if (!swapSticks) return label;
  if (input === 'jog') return INPUT_LABELS.zoom;
  if (input === 'zoom') return INPUT_LABELS.jog;
  return input === 'tracks' ? 'LS ↕' : label;
}

export function isPadInput(value: unknown): value is PadInput {
  return typeof value === 'string' && Object.hasOwn(INPUT_LABELS, value);
}

const AXES: readonly PadInput[] = ['jog', 'zoom', 'tracks', 'shuttle'];
/** Buttons and analog controls cannot stand in for each other. */
export function isPadAxis(input: PadInput): input is PadAxis {
  return AXES.includes(input);
}
