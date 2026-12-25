// A person who uses the app in English must never read Chinese. The source texts ARE
// Chinese, so this walks the source and asks, for every Chinese text in it, what an
// English user would see:
//   1. t('…') / tData('…') needs an English entry, in any quoting.
//   2. A Chinese text next to a place that shows it (a toast, a chat error, an attribute)
//      must go through t().
//   3. Every other Chinese text (a constant, an error, a server message) needs an entry
//      tMessage() finds, because the interface shows it from there.
// What stays Chinese on purpose is listed below, with the reason.
// npx tsx src/i18n/shownText.verify.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { EN } from './dict/en';
import { ensureLocaleDict, setLocale, t, tData } from './locale';
import { tMessage, tName } from './message';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Chinese characters and the wide punctuation that comes with them. */
const HAN = /[\p{Script=Han}\u3001-\u303f\uff01-\uffef]/u;

/** Files (or folders, ending in /) whose Chinese is never read by a person as interface text. */
const NOT_INTERFACE: Readonly<Record<string, string>> = {
  'src/agent/tool-routing.ts': 'instructions for the model, and words that recognize a request',
  'src/agent/tool-activation.ts': 'words that recognize a read-only request',
  'src/agent/timelineDelta.ts': 'timeline changes described to the model',
  'src/agent/vision.ts': 'prompt of the image description and its result, both read by the model',
  'src/agent/sceneQuality.ts': 'review of a scene plan, answered to the model',
  'src/agent/skills/skill-deps.ts': 'dependency list in the system prompt, English first',
  'src/editor/silenceRebuild.ts': 'reasons the silence tool gives the model',
  'server/external-agent/mcp-prompts.ts': 'prompts for external agents',
  'server/plugins/stock.ts': 'search warnings, returned to the model by the stock tool',
  'server/storage-relocation.ts': 'the API sends only the error code; the interface has its own texts',
  'src/captions/segmenterData.ts': 'word list of the Chinese line breaker',
  'src/transcript/edit.ts': 'filler words looked for in a transcript',
  'src/transcript/phrases.ts': 'punctuation that ends a phrase',
  'desktop/bootstrap.ts': 'shown before any language is known, in Chinese and English together',
  'desktop/runtime-preflight.ts': 'shown before any language is known, in Chinese and English together',
};
/** Single texts in files that are otherwise checked. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  // Notes the model reads at the start of the next turn.
  'src/agent/agent-session.ts': ['（用户拒绝了上述提案，未应用任何改动。不要自动重试生成。）'],
  'src/agent/useAgentProposalActions.ts': [
    '（已应用提案：17/27 项操作。）',
    '（工程在上一提案生成后发生了变化。请基于当前 <editor_state> 重新提出与上一提案等价的修改方案。）',
  ],
  'src/agent/external-bridge-runtime.ts': ['这个操作会作用于真实工程。请在 OpenChatCut 中确认后重试同一次调用。'],
  'src/agent/useServerRunFreezeActions.ts': ['用户结束了暂停的服务端任务。'],
  'server/plugins/skill-install.ts': ['技能已安装到用户技能目录，面板会自动展示。'],
  // Frame of a text for the model.
  'src/agent/systemPrompt.ts': ['[17] 27 37「47」@57 +67'],
  'src/products/catalog.ts': ['【Product brief】', '【/Product brief】'],
  // Names of undo steps, never shown.
  'src/components/timeline/useTimelineShortcuts.ts': ['微移所选片段', '粘贴片段效果'],
  // A language is listed under its own name.
  'src/captions/CaptionStyleMenu.tsx': ['日本語'],
  'src/captions/CaptionsControls.tsx': ['日本語'],
  'src/captions/captionCueMenu.ts': ['日本語'],
  // Looked for in the server's message; the interface has its own text.
  'src/handheld/sheets/fileBrowserModel.ts': ['该路径不在已添加的本地素材目录中'],
  // Said in both languages already.
  'desktop/main.ts': ['OpenChatCut 启动失败 / failed to start'],
  'shared/model-packs/catalog.ts': ['17（27）', '请到 设置 → 本地模型17 下载：27（Settings → Local models37: 47）'],
  // One syllable a provider is asked to speak when a key is tested.
  'server/key-probes.ts': ['测'],
  // The API sends only the error code.
  'server/plugins/settings.ts': [
    '请在桌面端关闭工程库并迁移存储目录。', '当前工程目录由运行配置固定，不能从设置迁移。',
    '工程位置必须是绝对路径。', '媒体位置必须是绝对路径。',
  ],
  // Lines of the server log.
  'server/media-dir.ts': ['[media-dir] 已迁移 17 个素材:27 → 37', '[media-dir] 老素材同步失败:17'],
  'server/plugins/upload-routes.ts': [
    '[R2 回源] 17: 27', '[R2 回源] 17 (27 bytes)', '[R2 回源] 17: client aborted mid-download',
  ],
};
/** The tools answer the model. A person only sees the error of a failed call in the chat. */
const TOOL_ANSWERS = ['src/agent/tools/', 'src/script/'];

/** Calls that put their first argument on the screen. */
const SHOWING_CALL = /^(?:showAppToast|alert|confirm|prompt|set\w*(?:Error|Note|Msg|Message|Notice)|show\w*Error|onError)$/;
const SHOWING_ATTRIBUTE = /^(?:alt|aria-label|placeholder|title|data-tip)$/;

interface Node { readonly type: string; readonly [key: string]: unknown }
const isNode = (value: unknown): value is Node =>
  !!value && typeof value === 'object' && typeof (value as Node).type === 'string';

function sourceFiles(folder: string): string[] {
  return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'i18n' || entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(?:verify|check|test)\.|verify-helper|\.d\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** The text a node stands for; the values of a template become a neutral sample. */
function textOf(node: Node): string | null {
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const parts = [textOf(node.left as Node), textOf(node.right as Node)];
    return parts.includes(null) ? null : parts.join('');
  }
  if (node.type === 'StringLiteral') return String(node.value);
  if (node.type === 'JSXText') return String(node.value).trim();
  if (node.type !== 'TemplateLiteral') return null;
  return (node.quasis as { value: { cooked: string } }[])
    .map((quasi, index) => (index ? `${index}7` : '') + quasi.value.cooked).join('');
}

function calleeName(node: Node): string {
  const callee = node.callee as Node;
  if (callee.type === 'Identifier') return String(callee.name);
  return callee.type === 'MemberExpression' ? String((callee.property as Node).name ?? '') : '';
}

const keyName = (node: Node): string => String((node.key as Node | undefined)?.name ?? (node.key as Node | undefined)?.value ?? '');
const inEnglish = (text: string): boolean =>
  [t, tData, tMessage, tName].some((translate) => !HAN.test(translate(text)));

interface Place { translated: boolean; shown: boolean; error: boolean; native: boolean }
const problems: string[] = [];
const usedExceptions = new Set<string>();

function check(file: string, node: Node, text: string, place: Place): void {
  const line = (node.loc as { start: { line: number } }).start.line;
  const say = (why: string) => problems.push(`${file}:${line} ${why}: ${JSON.stringify(text)}`);
  if (ALLOWED[file]?.includes(text)) { usedExceptions.add(`${file}::${text}`); return; }
  if (place.translated) { if (!inEnglish(text)) say('has no English entry'); return; }
  if (place.shown) { say('is shown without t()'); return; }
  if (TOOL_ANSWERS.some((folder) => file.startsWith(folder)) && !place.error) return;
  if (!inEnglish(text)) say('has no English entry and never goes through t()');
}

/** Text a Chinese reader gets and nobody else: `nameZh: '…'`, `zh ? '…' : 'English'`. */
function chineseOnly(parent: Node, key: string, code: string): boolean {
  if (key === 'consequent' && (parent.type === 'ConditionalExpression' || parent.type === 'IfStatement')) {
    const test = parent.test as unknown as { start: number; end: number };
    return /(?:^|=== ')zh'?$/.test(code.slice(test.start, test.end));
  }
  // Words a search recognizes are matched, never shown.
  if (key === 'value' && parent.type === 'ObjectProperty') return /Zh$|^zh|^(?:\w*[kK]eywords|aliases|scenarios)$/.test(keyName(parent));
  if (key === 'init' && parent.type === 'VariableDeclarator') return /(?:^|_)ZH(?:_|$)/.test(String((parent.id as Node).name));
  // Calls that receive both languages and pick one.
  return key === 'arguments' && parent.type === 'CallExpression' && /^(?:localizedCatalogText|dialogTitle)$/.test(calleeName(parent));
}

/** Where the Chinese characters of the current file are, so that code without any is skipped quickly. */
let positions: number[] = [];
function hasChinese(node: Node): boolean {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle]! < (node.start as number)) low = middle + 1; else high = middle;
  }
  return low < positions.length && positions[low]! < (node.end as number);
}

function walk(file: string, node: Node, place: Place, code: string): void {
  if (!hasChinese(node)) return;
  let here = place;
  if (node.type === 'CallExpression') {
    const name = calleeName(node);
    if (name === 't' || name === 'tData' || name === 'translate') here = { ...place, translated: true };
    else if (SHOWING_CALL.test(name)) here = { ...place, shown: true };
    else here = { ...place, shown: false };
  } else if (node.type === 'JSXOpeningElement') {
    // An attribute of our own component is that component's business: it may translate it.
    here = { ...place, native: /^[a-z]/.test(String((node.name as Node).name ?? '')) };
  } else if (node.type === 'JSXAttribute') {
    here = { ...place, shown: place.native && SHOWING_ATTRIBUTE.test(String((node.name as Node).name)) };
  } else if (node.type === 'JSXText') here = { ...place, shown: true };
  else if (node.type === 'NewExpression' && calleeName(node).endsWith('Error')) here = { ...place, shown: false, error: true };
  else if (node.type === 'ObjectProperty') here = { ...place, shown: false, error: place.error || keyName(node) === 'error' };
  else if (node.type === 'ObjectExpression') {
    const role = (node.properties as Node[]).find((property) => keyName(property) === 'role')?.value as Node | undefined;
    const isChatLine = role?.type === 'StringLiteral' && (role.value === 'error' || role.value === 'note');
    for (const property of node.properties as Node[]) {
      if (isChatLine && keyName(property) === 'text') walk(file, property.value as Node, { ...place, shown: true }, code);
      else walk(file, property, place, code);
    }
    return;
  } else if (/Function/.test(node.type) || node.type === 'BinaryExpression') here = { ...place, shown: false };
  const text = textOf(node);
  const joined = node.type === 'BinaryExpression' && text !== null;
  if (text !== null && HAN.test(text)) check(file, node, text, here);
  for (const [key, value] of Object.entries(node)) {
    if (joined && key !== 'operator') continue;
    if (chineseOnly(node, key, code)) continue;
    if (key === 'loc' || key === 'extra' || key === 'quasis' || key.endsWith('Comments')) continue;
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) walk(file, child, here, code);
  }
}

setLocale('en');
await ensureLocaleDict('en');
const chinese = Object.entries(EN).filter(([, english]) => HAN.test(english)).map(([key]) => key);
assert.equal(chinese.length, 0, `these English entries still contain Chinese characters or punctuation:\n  ${chinese.join('\n  ')}`);

const files = ['src', 'server', 'shared', 'desktop'].flatMap(sourceFiles);
assert.ok(files.length > 400, `expected to scan the app source, saw ${files.length} files`);
let checked = 0;
for (const file of files) {
  const code = readFileSync(join(ROOT, file), 'utf8');
  if (!HAN.test(code)) continue;
  const exception = Object.keys(NOT_INTERFACE).find((path) => file === path || (path.endsWith('/') && file.startsWith(path)));
  if (exception) { usedExceptions.add(exception); continue; }
  checked += 1;
  const ast = parse(code, { sourceType: 'module', plugins: file.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'] });
  positions = [...code.matchAll(new RegExp(HAN, 'gu'))].map((match) => match.index);
  walk(file, ast.program as unknown as Node, { translated: false, shown: false, error: false, native: false }, code);
}
const stale = [
  ...Object.keys(NOT_INTERFACE),
  ...Object.entries(ALLOWED).flatMap(([file, texts]) => texts.map((text) => `${file}::${text}`)),
].filter((entry) => !usedExceptions.has(entry));

assert.equal(problems.length, 0, `an English user would read Chinese here:\n  ${problems.join('\n  ')}`);
assert.equal(stale.length, 0, `these exceptions no longer match anything, remove them:\n  ${stale.join('\n  ')}`);
console.log(`shownText.verify: every Chinese text in ${checked} of ${files.length} files reaches an English user in English`);
