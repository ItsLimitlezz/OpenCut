// STUB: replaced by the input package (src/handheld/{gamepad,focus,osk,dialogs}).
import type { RefObject } from 'react';

export type PadContext = 'main' | 'sheet' | 'trim' | 'osk';
export type PadButton = 'a' | 'b' | 'x' | 'y' | 'lb' | 'rb' | 'view' | 'menu' | 'ls' | 'rs' | 'up' | 'down' | 'left' | 'right';
export type PadAxis = 'jog' | 'zoom' | 'tracks' | 'shuttle';
export type PadInput = PadButton | PadAxis;
export type PadEvent =
  | { kind: 'press' | 'repeat' | 'release'; button: PadButton }
  | { kind: 'axis'; axis: PadAxis; value: number }
  | { kind: 'disconnect' };
export interface PadMap { readonly swapSticks: boolean }

const DEFAULTS: Record<string, PadInput> = {
  accept: 'a', back: 'b', 'play-pause': 'x', split: 'y', 'seek-back': 'lb', 'seek-fwd': 'rb', 'sheet-prev': 'lb', 'sheet-next': 'rb',
  'quick-menu': 'view', 'all-actions': 'menu', jog: 'jog', shuttle: 'shuttle', zoom: 'zoom', tracks: 'tracks', scroll: 'tracks',
  'context-menu': 'rs', 'trim-commit': 'a', 'trim-cancel': 'b', 'trim-back': 'lb', 'trim-fwd': 'rb',
};
const LABELS: Partial<Record<PadInput, string>> = {
  a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'LB', rb: 'RB', view: 'View', menu: 'Menu', rs: 'R3',
  jog: 'LS ↔', zoom: 'RS ↔', tracks: 'RS ↕', shuttle: 'LT / RT',
};
const MAP: PadMap = { swapSticks: false };
const ACTIONS: Record<PadContext, readonly string[]> = {
  main: ['accept', 'play-pause', 'split', 'seek-back', 'seek-fwd', 'quick-menu', 'all-actions', 'jog', 'shuttle', 'zoom', 'tracks', 'context-menu'],
  sheet: ['accept', 'back', 'play-pause', 'sheet-prev', 'sheet-next', 'quick-menu', 'all-actions', 'scroll'],
  trim: ['trim-commit', 'trim-cancel', 'trim-back', 'trim-fwd', 'jog', 'shuttle', 'zoom'],
  osk: [],
};

export const effectivePadMap = (): PadMap => MAP;
export const subscribePadmap = (_: () => void) => () => undefined;
export const padInputFor = (_: PadContext, action: string): PadInput | null => DEFAULTS[action] ?? null;
export const padInputLabel = (input: PadInput, _swapSticks?: boolean): string => LABELS[input] ?? input;
export const resolvePadAction = (e: PadEvent, ctx: PadContext, _map: PadMap): string | null => (e.kind === 'press' || e.kind === 'axis'
  ? ACTIONS[ctx].find((action) => DEFAULTS[action] === (e.kind === 'axis' ? e.axis : e.button)) ?? null : null);
export const padContext = (base: PadContext): PadContext => base;
export const runPadAction = (_action: string, _e: PadEvent): boolean => false;
export function useGamepad(_onEvent: (e: PadEvent) => void): void { /* stub */ }
export function useFocusScope(
  _ref: RefObject<HTMLElement | null>, _options: { active: boolean; restoreKey?: string; onDismiss?: () => void },
): void { /* stub */ }
export const HandheldInputHost = () => null;
export const PadRemapPanel = () => null;
export const promptDialog = (text: string, value = ''): Promise<string | null> => Promise.resolve(window.prompt(text, value));
