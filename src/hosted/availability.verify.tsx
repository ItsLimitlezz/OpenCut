// What the editor offers on the person's own computer, to an admin of a server, and to somebody without that
// role. A page is made for one person, so each of them gets a process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { HOSTED_META } from '../../shared/hosted-editor';

const role = process.argv[2];
if (!role) {
  for (const name of ['own', 'admin', 'member']) {
    execFileSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), name], { stdio: 'inherit' });
  }
  console.log('availability.verify: ok');
  process.exit();
}

/** Without a page to look at: styles, and the panels of the library, which need Vite. */
const LEFT_OUT: Record<string, string> = { '.css': '', '/library/LibraryPanel.tsx': 'export const LibraryPanel = () => null;' };
registerHooks({ load: (url, context, next) => {
  const source = Object.entries(LEFT_OUT).find(([end]) => url.endsWith(end))?.[1];
  return source === undefined ? next(url, context) : { format: 'module', source, shortCircuit: true };
} });
// Some stores are only made for the browser. Here everything is drawn once, so what they hold now will do.
const react = createRequire(import.meta.url)('react') as typeof import('react');
const { useSyncExternalStore } = react;
react.useSyncExternalStore = (subscribe, read) => useSyncExternalStore(subscribe, read, read);
const isAdmin = role === 'admin';
const own = role === 'own';
const emptyStorage = { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
const page = JSON.stringify({ user: { id: 'u1', login: 'vera', name: 'Vera', isAdmin } });
Object.assign(globalThis, {
  window: globalThis,
  screen: { height: 1080 },
  location: { hash: '#/editor/p1', origin: 'http://occ.invalid', search: '' },
  localStorage: emptyStorage, sessionStorage: emptyStorage, indexedDB: {},
  addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }),
  document: {
    querySelector: (selector: string) => (!own && selector.includes(HOSTED_META) ? { getAttribute: () => page } : null),
    documentElement: { style: { setProperty() {} }, setAttribute() {}, dataset: {} },
    addEventListener() {}, removeEventListener() {},
  },
});
const requests: string[] = [];
globalThis.fetch = async (input) => {
  requests.push(String(input));
  return Response.json({});
};

const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { setLocale } = await import('../i18n/locale');
setLocale('zh');
/** The label or tooltip of every button that is shown. */
const buttons = (element: React.ReactElement) => [...renderToStaticMarkup(element).matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)]
  .map(([, attributes, content]) => /aria-label="([^"]*)"/.exec(attributes!)?.[1] ?? content!.replace(/<[^>]*>/g, '').trim());
const offers = (shown: readonly string[], label: string, expected: boolean) => (
  assert.equal(shown.includes(label), expected, `${role}: ${label} in ${shown.join(' | ')}`));

const { TopBar } = await import('../components/TopBar');
const bar = buttons(createElement(TopBar, { projectId: 'p1', projectName: 'Film', canUndo: true, canRedo: true }));
offers(bar, '账户', !own);
offers(bar, '外部 Agent 接入 (MCP)', own);
offers(bar, '生成任务', own || isAdmin);
offers(bar, '切换面板布局', own || isAdmin);
offers(bar, '导出历史', true);

const { Dashboard } = await import('../components/Dashboard');
const nothing = async () => undefined;
const home = buttons(createElement(Dashboard, {
  projects: [], onOpen() {}, onNew: nothing, onRename: nothing, onDuplicate: nothing, onDelete: nothing, onExport: nothing, onImport: nothing,
} as unknown as Parameters<typeof Dashboard>[0]));
offers(home, '账户', !own);
offers(home, '外部 Agent 接入 (MCP)', own);
offers(home, '设置 · API 密钥', own || isAdmin);
offers(home, '清理素材', own);
offers(home, '导入工程', true);

// The handheld layout leaves out the same things.
const { SHEET_TABS } = await import('../handheld/sheets/sheets');
assert.equal(SHEET_TABS.some(({ id }) => id === 'agent'), own || isAdmin);
const { MenuSheet } = await import('../handheld/sheets/MenuSheet');
const menu = buttons(createElement(MenuSheet, {
  bar: { projectId: 'p1', projectName: 'Film' }, onOpenSheet() {}, onOpenSettings() {}, onOpenMcpGuide() {}, onClose() {},
} as unknown as Parameters<typeof MenuSheet>[0]));
offers(menu, '退出登录', !own);
offers(menu, '外部 Agent 接入 (MCP)', own);
offers(menu, 'Agent', own || isAdmin);
offers(menu, '设置', own || isAdmin);
offers(menu, '生成任务', own || isAdmin);
offers(menu, '导出历史', true);

// Links are downloaded by the server, which does that for its admins only. Drives are those of this computer.
const { LibrarySheet } = await import('../handheld/sheets/LibrarySheet');
const mediaSheet = buttons(createElement(LibrarySheet, {
  panel: {}, sheets: { sheet: 'media', libraryTab: '我的素材', libraryMounted: true, setLibraryTab() {}, close() {} },
} as unknown as Parameters<typeof LibrarySheet>[0]));
offers(mediaSheet, '从链接导入', own || isAdmin);
const { NetworkImportDialog } = await import('../media/NetworkImportDialog');
const dialog = (pick?: () => void) => buttons(createElement(NetworkImportDialog, { close() {}, receive() {}, importRecord: nothing, pick }));
offers(dialog(), '继续', true);
offers(dialog(), '选择文件', false);
offers(dialog(() => undefined), '选择文件', true);

const { TranscriptPanel } = await import('../transcript/TranscriptPanel');
const clip = { id: 'c1', kind: 'audio', track: 'track_a1', name: 'Voice', src: '/media/uploads/a.wav', startFrame: 0, durationInFrames: 90 };
const transcript = (item: object) => buttons(createElement(TranscriptPanel, {
  reviewProject: { timelines: [] }, playerRef: { current: null }, fps: 30, items: [item], trackOptions: [{ id: 'track_a1', alias: 'A1', kind: 'audio' }],
} as unknown as Parameters<typeof TranscriptPanel>[0]));
assert.equal(transcript(clip).some((label) => label.startsWith('转写 ')), own || isAdmin);
offers(transcript(clip), '导入 SRT', true);

const { SETTINGS_CATEGORIES } = await import('../components/settings/settingsSchema');
const categories = SETTINGS_CATEGORIES.map(({ key }) => key as string);
for (const key of ['cloud', 'interface']) assert.equal(categories.includes(key), own, key);

// Nobody without the role asks for keys or models. The gate would refuse, and an error would be shown.
const { syncAgentBackends } = await import('../app/appShell');
requests.length = 0;
await syncAgentBackends(() => true);
assert.equal(requests.length > 0, own || isAdmin);
assert(requests.every((address) => address.startsWith('/')), 'addresses are relative');
process.exit();
