// Decisions of the handheld shell that need no browser: which layout runs, the
// order of the panels, the action search, the file browser's paths and what
// the controller does in the editor. npx tsx --tsconfig tsconfig.app.json src/handheld/shell.verify.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AgentLocalMediaEntry } from '../../shared/agent-local-media';
import { bindAction } from '../shortcuts/actionRegistry';
import { SHORTCUT_CATALOG } from '../shortcuts/catalog';
import { editorPadTarget, type PadHost } from './handheldPad';
import { arrangeEntries, browseProblem, formatSize, OUTSIDE_ROOTS_TEXT, parentPath, pathCrumbs } from './sheets/fileBrowserModel';
import { editorMenuSections, searchActions } from './sheets/menuActions';
import { isDockedSheet, neighbourSheet, SHEET_TABS } from './sheets/sheets';
import { handheldScale, resolveUiMode, uiSize } from './uiMode';

// ── Which layout ──
const ally = { search: '', stored: null, coarse: true, height: 864 };
assert.equal(resolveUiMode(ally), 'handheld', 'a small touch screen starts in the handheld layout');
assert.equal(resolveUiMode({ ...ally, coarse: false }), 'desktop', 'a small laptop screen does not');
assert.equal(resolveUiMode({ ...ally, height: 1080 }), 'desktop', 'neither does a large touch screen');
assert.equal(resolveUiMode({ ...ally, stored: 'desktop' }), 'desktop', 'the saved choice outranks the guess');
assert.equal(resolveUiMode({ ...ally, stored: 'desktop', search: '?ui=handheld' }), 'handheld', 'the launcher outranks the saved choice');
assert.equal(resolveUiMode({ ...ally, stored: 'nonsense', search: '?ui=tv' }), 'handheld', 'unknown values are ignored');
assert.equal(handheldScale(1280), 1);
assert.equal(handheldScale(1920), 1.5, 'the Ally at 100% scaling gets everything half as large again');
assert.equal(handheldScale(1024), 1, 'nothing shrinks below the 1280 px sizes');
assert.equal(uiSize(28, 44), 28, 'the desktop keeps its own sizes');

// ── Order of the panels ──
const walk = SHEET_TABS.map((_, index) => index).reduce<string[]>((seen) => [...seen, neighbourSheet((seen.at(-1) ?? null) as never, 1)], []);
assert.deepEqual(walk, SHEET_TABS.map((tab) => tab.id), 'RB visits every panel once, starting at the first');
assert.equal(neighbourSheet('agent', 1), 'media');
assert.equal(neighbourSheet('media', -1), 'agent');
assert.equal(neighbourSheet(null, -1), 'agent');
assert.ok(isDockedSheet('mixer') && !isDockedSheet('menu') && !isDockedSheet('timeline') && !isDockedSheet(null));

// ── All actions, and searching them ──
const sections = editorMenuSections('zh');
const actions = sections.flatMap((section) => section.actions);
const ids = actions.map((action) => action.id);
assert.equal(new Set(ids).size, ids.length, 'no action is listed twice');
// These three are rows of the project section and of the panel list.
const elsewhere = ['keyboard-shortcuts', 'save-version', 'ask-ai'];
assert.deepEqual(SHORTCUT_CATALOG.map((action) => action.id).filter((id) => !ids.includes(id) && !elsewhere.includes(id)), [], 'every shortcut can be reached without a keyboard');
const watching = editorMenuSections('zh', false).flatMap((section) => section.actions.map((action) => action.id));
assert.ok(watching.includes('play-pause') && !watching.includes('split') && !watching.includes('delete'), 'somebody who only watches is offered no edits');
const named = (query: string) => searchActions(actions, query).map((action) => action.id);
assert.equal(named('split')[0], 'split', 'names that start with the words come first');
assert.ok(named('delete ripple').includes('ripple-delete'), 'words match in any order');
assert.ok(named('波纹').includes('ripple-delete'), 'and in the language on screen');
assert.deepEqual(named('split banana'), []);
assert.equal(named('  ').length, actions.length);
let shifted: boolean | undefined;
const unbind = bindAction('delete', (payload) => { shifted = payload?.shift; });
actions.find((action) => action.id === 'ripple-delete')!.run();
assert.equal(shifted, true, 'ripple delete is delete with Shift');
unbind();

// ── File browser ──
assert.deepEqual(pathCrumbs('/home/me/Videos').map((crumb) => crumb.path), ['/', '/home', '/home/me', '/home/me/Videos']);
assert.deepEqual(pathCrumbs('C:\\Users\\me').map((crumb) => crumb.path), ['C:\\', 'C:\\Users', 'C:\\Users\\me']);
assert.deepEqual(pathCrumbs('\\\\nas\\media\\2026').map((crumb) => crumb.path), ['\\\\nas\\media', '\\\\nas\\media\\2026']);
assert.equal(parentPath('C:\\Users'), 'C:\\', 'C: without a backslash would be the current folder of that drive');
assert.equal(parentPath('/'), null);
const file = (name: string, kind: AgentLocalMediaEntry['kind']): AgentLocalMediaEntry => ({ name, path: `/${name}`, kind });
const folder = [file('clip 10.mp4', 'video'), file('logo.svg', 'svg'), file('clip 2.mp4', 'video'), file('.cache', 'directory'), file('Zoo', 'directory')];
assert.deepEqual(arrangeEntries(folder, 'all').map((entry) => entry.name), ['Zoo', '.cache', 'clip 2.mp4', 'clip 10.mp4', 'logo.svg']);
assert.deepEqual(arrangeEntries(folder, 'image').map((entry) => entry.name), ['Zoo', '.cache', 'logo.svg'], 'folders stay, or there is no way down');
assert.deepEqual([900, 1536, 25 * 1024 ** 2, 3 * 1024 ** 5].map(formatSize), ['900 B', '1.5 KB', '25 MB', '3072 TB']);
assert.ok(browseProblem({ code: 'IMPORT_ROOTS_NOT_CONFIGURED', message: '' }));
const outside = browseProblem({ code: 'PATH_OUTSIDE_IMPORT_ROOTS', message: '' });
assert.ok(outside);
assert.equal(browseProblem({ message: `Error invoking remote method 'x': Error: ${OUTSIDE_ROOTS_TEXT}` }), outside, 'the desktop app loses the code on the way');
assert.ok(readFileSync(new URL('../../server/local-path-import.ts', import.meta.url), 'utf8').includes(OUTSIDE_ROOTS_TEXT), 'and the server still says it like this');
assert.equal(browseProblem({ code: 'ENOENT', message: 'ENOENT: no such file' }), null);

// ── The controller in the editor ──
const calls: string[] = [];
const note = (name: string) => (...values: unknown[]) => { calls.push([name, ...values].join(' ')); };
const took = (): string[] => calls.splice(0);
const control = {
  split: note('split'), beginTrim: note('trim'), nudge: note('nudge'), commit: note('commit'), cancel: note('cancel'),
  zoomBy: (factor: number) => { calls.push(factor > 1 ? 'zoom in' : 'zoom out'); }, shuttle: note('shuttle'), scrollTracks: note('tracks'),
};
const host: PadHost = {
  context: 'main', control: { current: control },
  shortcutApi: { current: { getPlayhead: () => 100, seekTo: note('seek'), zoomBy: note('desktop zoom') } as never },
  player: { current: { pause: note('pause'), isPlaying: () => false } as never },
  closeSheet: note('close'), stepSheet: note('step'), openMenu: note('menu'), openQuickMenu: note('quick'), openClipMenu: note('clip menu'),
};
const pad = editorPadTarget(() => host);
for (const action of ['back', 'sheet-prev', 'sheet-next', 'all-actions', 'quick-menu', 'context-menu', 'split', 'trim-commit', 'trim-cancel', 'trim-back', 'trim-fwd']) pad.run(action, 1, 16);
assert.deepEqual(took(), ['close', 'step -1', 'step 1', 'menu', 'quick', 'clip menu', 'split', 'commit', 'cancel', 'nudge -1', 'nudge 1']);
pad.run('zoom', 0.5, 16); pad.run('zoom', -0.5, 16); pad.run('shuttle', 1, 16); pad.run('jog', 1, 16);
const moves = took();
assert.deepEqual(moves.slice(0, 3), ['zoom in', 'zoom out', 'shuttle 1']);
assert.ok(Number(moves[3]!.split(' ')[1]) < 1, 'the stick is finer than the triggers');
pad.rest(); pad.disconnect();
assert.deepEqual(took(), ['shuttle 0', 'pause'], 'losing the controller stops the video');
// The full timeline has no control of its own; the playhead still has to move.
const full = editorPadTarget(() => ({ ...host, control: { current: null } }));
full.run('shuttle', 1, 16); full.run('zoom', 1, 16);
assert.deepEqual(took().map((call) => call.replace(/[\d.]+$/, 'n')), ['seek n', 'desktop zoom n']);
const distance = (polls: number, ms: number, value: number) => {
  let frame = 0;
  const api = { getPlayhead: () => frame, seekTo: (next: number) => { frame = next; } };
  const target = editorPadTarget(() => ({ ...host, control: { current: null }, shortcutApi: { current: api as never } }));
  for (let poll = 0; poll < polls; poll += 1) target.run('jog', value, ms);
  target.rest();
  return frame;
};
assert.ok(distance(60, 1000 / 60, 0.05) > 0, 'a light push moves the full timeline too');
assert.ok(Math.abs(distance(60, 1000 / 60, 1) - distance(45, 1000 / 45, 1)) <= 1, 'as fast on a 90 Hz screen as on a 60 Hz one');
const unplay = bindAction('play-pause', note('play'));
pad.run('play-pause', 1, 0);
assert.equal(took()[0]?.startsWith('play'), true, 'everything else is an editor action');
unplay();

console.log('handheld shell: ok');
