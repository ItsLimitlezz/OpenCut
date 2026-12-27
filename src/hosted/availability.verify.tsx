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

/** Without a page to look at: styles, pictures, and the panels of the library, which need Vite. */
const LEFT_OUT: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.(?:css|svg|png)(?:\?|$)/, 'export default "";'], [/\/library\/LibraryPanel\.tsx$/, 'export const LibraryPanel = () => null;'],
];
registerHooks({ load: (url, context, next) => {
  const source = LEFT_OUT.find(([name]) => name.test(url))?.[1];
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
offers(bar, '连接你自己的 Claude Code', !own);
offers(bar, '修改建议', !own);
offers(bar, '生成任务', own || isAdmin);
offers(bar, '切换面板布局', own || isAdmin);
offers(bar, '导出历史', true);

const { Dashboard } = await import('../components/Dashboard');
const nothing = async () => undefined;
const dashboard = {
  projects: [], onOpen() {}, onNew: nothing, onRename: nothing, onDuplicate: nothing, onDelete: nothing, onExport: nothing, onImport: nothing,
} as unknown as Parameters<typeof Dashboard>[0];
const home = buttons(createElement(Dashboard, dashboard));
offers(home, '账户', !own);
offers(home, '外部 Agent 接入 (MCP)', own);
offers(home, '连接你自己的 Claude Code', !own);
offers(home, '设置 · API 密钥', own || isAdmin);
offers(home, '清理素材', own || isAdmin);
offers(home, '导入工程', true);

// A new server first needs an AI for its chat, and only an administrator can connect one. The chat shows the
// same three ways, instead of all that is not set up yet.
const { applyAgentModelStatus } = await import('../agent/model-selection');
const { CapabilityBanner } = await import('../components/chat/CapabilityGapBanner');
const WAYS = ['使用 Claude 订阅', '使用 ChatGPT 订阅', '输入 API Key'];
const chat = () => buttons(createElement(CapabilityBanner, {
  controller: { t: (key: string) => key, props: { onOpenSettings() {} } } as unknown as Parameters<typeof CapabilityBanner>[0]['controller'],
}));
assert.equal(chat().some((label) => WAYS.includes(label)), false, 'not before the models are known');
applyAgentModelStatus({}, {});
for (const way of WAYS) {
  offers(buttons(createElement(Dashboard, dashboard)), way, isAdmin);
  offers(chat(), way, isAdmin);
}
offers(chat(), '去设置配置', !isAdmin);

// The handheld layout leaves out the same things.
const { SHEET_TABS } = await import('../handheld/sheets/sheets');
assert.equal(SHEET_TABS.some(({ id }) => id === 'agent'), own || isAdmin);
const { MenuSheet } = await import('../handheld/sheets/MenuSheet');
const menu = buttons(createElement(MenuSheet, {
  bar: { projectId: 'p1', projectName: 'Film' }, onOpenSheet() {}, onOpenSettings() {}, onOpenMcpGuide() {}, onClose() {},
} as unknown as Parameters<typeof MenuSheet>[0]));
offers(menu, '退出登录', !own);
offers(menu, '外部 Agent 接入 (MCP)', own);
offers(menu, '连接你自己的 Claude Code', !own);
offers(menu, '修改建议', !own);
offers(menu, 'Agent', own || isAdmin);
offers(menu, '设置', own || isAdmin);
offers(menu, '生成任务', own || isAdmin);
offers(menu, '导出历史', true);

// Behind one button: the guide for this computer, or the keys of a server.
const { loadMcpGuideDialog } = await import('../components/settings/mcpGuideLoader');
assert.equal((await loadMcpGuideDialog()).McpGuideDialog.name, own ? 'McpGuideDialog' : 'HostedAgents');

// Links are downloaded by the server, which does that for its admins only. Drives are those of this computer.
const { LibrarySheet } = await import('../handheld/sheets/LibrarySheet');
const mediaSheet = buttons(createElement(LibrarySheet, {
  panel: {}, sheets: { sheet: 'media', libraryTab: '我的素材', libraryMounted: true, setLibraryTab() {}, close() {} },
} as unknown as Parameters<typeof LibrarySheet>[0]));
offers(mediaSheet, '从链接导入', own || isAdmin);
const { NetworkImportDialog } = await import('../media/NetworkImportDialog');
const importDialog = (pick?: () => void) => buttons(createElement(NetworkImportDialog, { close() {}, receive() {}, importRecord: nothing, pick }));
offers(importDialog(), '继续', true);
offers(importDialog(), '选择文件', false);
offers(importDialog(() => undefined), '选择文件', true);

const { TranscriptPanel } = await import('../transcript/TranscriptPanel');
const clip = { id: 'c1', kind: 'audio', track: 'track_a1', name: 'Voice', src: '/media/uploads/a.wav', startFrame: 0, durationInFrames: 90 };
const transcript = (item: object) => buttons(createElement(TranscriptPanel, {
  reviewProject: { timelines: [] }, playerRef: { current: null }, fps: 30, items: [item], trackOptions: [{ id: 'track_a1', alias: 'A1', kind: 'audio' }],
} as unknown as Parameters<typeof TranscriptPanel>[0]));
assert.equal(transcript(clip).some((label) => label.startsWith('转写 ')), own || isAdmin);
offers(transcript(clip), '导入 SRT', true);

// Everybody who may export gets every kind of output. Only where it goes is different.
const { ExportDialog } = await import('../export/ExportDialog');
const { ExportTabContent } = await import('../export/ExportDialogTabs');
const { createExportJobStore } = await import('../export/backgroundExportStore');
const timeline = { id: 't1', name: 'Cut', order: 0, fps: 30, width: 1920, height: 1080, selectedId: null, items: [{ ...clip, id: 'g1', kind: 'motion-graphic', track: 'track_v1' }] };
const project = { timelines: [timeline], assets: [], activeTimelineId: 't1' };
const dialog = createElement(ExportDialog, {
  state: timeline, project, projectId: 'p1', projectName: 'Film', exportJobs: createExportJobStore(), onClose() {},
} as unknown as Parameters<typeof ExportDialog>[0]);
const tabs = buttons(dialog);
for (const label of ['成片', '音轨', '动态图层', '字幕稿', '剪辑工程', '剪映草稿']) {
  assert(tabs.some((name) => name.startsWith(label)), `${role}: ${label} in ${tabs.join(' | ')}`);
}
assert(renderToStaticMarkup(dialog).includes('导出后自动质量检查'));
const tab = (name: string) => renderToStaticMarkup(createElement(ExportTabContent, {
  tab: name, state: timeline, project, base: 'Film', mgCount: 1, mgCodec: 'prores', includeMg: true, nleFormat: 'fcp_xml', setMgCodec() {}, setNleFormat() {}, setIncludeMg() {},
} as unknown as Parameters<typeof ExportTabContent>[0]));
assert(tab('xml').includes('同时打包动态图层'));
assert.equal(tab('mg').includes('WebM (.webm)'), !own);
assert.equal(tab('jianying').includes('目标草稿库'), own, 'a server cannot write into a folder of this computer');
assert.equal(tab('jianying').includes('解压 ZIP'), !own);

const { fieldPlaceholder, SETTINGS_CATEGORIES } = await import('../components/settings/settingsSchema');
const categories = SETTINGS_CATEGORIES.map(({ key }) => key as string);
for (const key of ['cloud', 'interface']) assert(categories.includes(key), key);
// A server has its own panes there. What only the desktop app can do is not offered.
const { VendorPane } = await import('../components/settings/settingsVendorPane');
const pageAt = (key: string) => SETTINGS_CATEGORIES.flatMap(({ groups }) => groups).flatMap(({ vendors }) => vendors).find((vendor) => vendor.key === key)!;
const pane = (key: string) => renderToStaticMarkup(createElement(VendorPane, {
  page: pageAt(key), hint: '', ctx: { status: null, values: {}, codex: {}, copilot: {}, claudeCode: {}, modelOptions: {} },
} as unknown as Parameters<typeof VendorPane>[0]));
assert.equal(pane('storage/projects').includes('OPENCHATCUT_DATA_DIR') || pane('storage/projects').includes('默认工程位置'), own);
assert.equal(pane('display/scale').includes('Ctrl/Cmd'), own);
assert.equal(pane('storage/r2').includes('工程、账户'), !own, 'says what is not copied');

// What the pages of the settings say is true where the server is. Its people sit at another computer.
const pages = SETTINGS_CATEGORIES.flatMap(({ groups }) => groups).flatMap(({ vendors }) => vendors);
assert.equal(pages.some(({ key }) => key === 'llm/xai-oauth'), own, 'the session of the Grok CLI on the person\'s own computer');
if (isAdmin) {
  const { ensureLocaleDict } = await import('../i18n/dictRegistry');
  const { t } = await import('../i18n/locale');
  await ensureLocaleDict('en');
  setLocale('en');
  const wrong = /this (?:computer|machine|device)|\.env\.local|development server|desktop app|SuperGrok|\/\/(?:localhost|127\.0\.0\.1)/i;
  const { hostedNote, hostedPane } = await import('./hostedPanes');
  for (const { key, note, fields = [] } of pages) {
    if (hostedPane(key)) continue; // A server has a page of its own there.
    for (const text of [hostedNote(key) ?? note, ...fields.flatMap((field) => [field.label, field.note, fieldPlaceholder(field, false, false)])]) {
      if (text) assert.doesNotMatch(t(text), wrong, `the page ${key}`);
    }
  }
  setLocale('zh');
}

// Nobody without the role asks for keys or models. The gate would refuse, and an error would be shown.
const { syncAgentBackends } = await import('../app/appShell');
requests.length = 0;
await syncAgentBackends(() => true);
assert.equal(requests.length > 0, own || isAdmin);
assert(requests.every((address) => address.startsWith('/')), 'addresses are relative');
process.exit();
