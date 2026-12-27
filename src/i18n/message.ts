// Finished Chinese texts that are only translated where they are SHOWN.
//
// Some texts reach the screen with their values already filled in: errors a library or
// the local server composed, summaries stored in a chat, names a new sequence received.
// They cannot be t() keys as they are, and changing them at the source would alter what
// is stored, compared or sent to the model. tMessage() finds the dictionary entry whose
// {placeholders} fit such a text and fills the values into the translation; without an
// entry the text comes back unchanged, like t().
import { getLocale, t } from './locale';
import { localeDicts } from './dictRegistry';
import { hostedPage } from '../hosted/hostedMode';

interface MessagePattern {
  readonly key: string;
  readonly names: readonly string[];
  readonly match: RegExp;
}

const HAN = /\p{Script=Han}/u;
const PLACEHOLDER = /\{(\w+)\}/g;
/** Values that are messages themselves (an error inside an error) are translated too. */
const NESTED = new Set(['message', 'error', 'reason', 'detail', 'details', 'hint', 'msg', 'label', 'at']);
/** Counts fit digits only, so that "{n} 个片段" does not claim the end of a longer sentence. */
const COUNT = /^(?:n|m|count|total|ok|ms|percent|seconds|status)$/;
const MEMO_LIMIT = 500;

let compiled: { dict: object; patterns: MessagePattern[]; memo: Map<string, string> } | null = null;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile(key: string): MessagePattern | null {
  const names = [...key.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  const literal = [...key.replace(PLACEHOLDER, '')].filter((char) => char !== ' ');
  const han = literal.filter((char) => HAN.test(char)).length;
  if (!names.length || han < 1 || (han === 1 && literal.length < 4)) return null; // "{a} 的 {b}" would fit anything
  const source = key.split(PLACEHOLDER).map((part, index) => {
    if (index % 2 === 0) return escapeRegExp(part);
    return COUNT.test(part) ? '([\\d.,]+)' : '([\\s\\S]*?)';
  }).join('');
  return { key, names, match: new RegExp(`^${source}$`, 'u') };
}

function patternsForLocale(): NonNullable<typeof compiled> {
  const { ui, uiFallback } = localeDicts(getLocale());
  if (compiled?.dict === ui) return compiled;
  // The most specific entry wins: the one with the most literal text.
  const patterns = [...new Set([...Object.keys(ui), ...Object.keys(uiFallback)])]
    .map(compile).filter((pattern): pattern is MessagePattern => pattern !== null)
    .sort((a, b) => b.key.replace(PLACEHOLDER, '').length - a.key.replace(PLACEHOLDER, '').length);
  compiled = { dict: ui, patterns, memo: new Map() };
  return compiled;
}

function translate(text: string): string {
  const exact = t(text);
  if (exact !== text) return exact;
  for (const { key, names, match } of patternsForLocale().patterns) {
    const found = match.exec(text);
    if (!found) continue;
    const values = Object.fromEntries(names.map((name, index) => {
      const value = found[index + 1]!;
      return [name, NESTED.has(name) ? tMessage(value) : value];
    }));
    return t(key, values);
  }
  // Several messages in one text: one per line, or a summary like "+2 片段 · 1 处改动".
  const joint = ['\n', ' · '].find((candidate) => text.includes(candidate));
  return joint ? text.split(joint).map(tMessage).join(joint) : text;
}

/** Errors of providers name a file for their key, but the people of a server only have its settings. */
const KEY_FILE = / in \.env\.local(?: and restart)?(?=\.|$)/g;

/** Show a finished Chinese message in the interface language; anything unknown stays as it is. */
export function tMessage(text: string): string {
  const isHosted = hostedPage() !== null;
  if (!HAN.test(text)) return isHosted ? text.replace(KEY_FILE, ' in Settings') : text;
  if (getLocale() === 'zh' && !isHosted) return text; // On a server, some Chinese texts say something else, too.
  const { memo } = patternsForLocale();
  const known = memo.get(text);
  if (known !== undefined) return known;
  const shown = translate(text);
  if (memo.size >= MEMO_LIMIT) memo.clear();
  memo.set(text, shown);
  return shown;
}

/** The text to show for a caught error. */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return tMessage(text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')); // added by Electron
}

// Names the editor gives by itself. They are stored in Chinese in every project (and the
// tools find clips and sequences by them), so only their display follows the language.
const DEFAULT_NAMES = new Set([
  '纯色', '文字', '字幕', '竖屏', '切换机位',
  '自动保存', '未命名版本', 'Agent 修改前', '外部 Agent 修改前', '离线编辑前自动版本', '未命名模板', '未命名风格',
]);
const NUMBERED_NAME = /^(序列|手动字幕|精彩片段|片段|字幕) (\d+)$/u;
const COPY_NAME = /^(.+) 副本$/u;

/** A stored default name ("序列 2", "纯色") in the interface language; a name the user chose is untouched. */
export function tName(name: string): string {
  if (getLocale() === 'zh' || !HAN.test(name)) return name;
  if (DEFAULT_NAMES.has(name)) return t(name);
  const numbered = NUMBERED_NAME.exec(name);
  if (numbered) return t(`${numbered[1]} {n}`, { n: numbered[2]! });
  const copy = COPY_NAME.exec(name);
  return copy ? t('{name} 副本', { name: tName(copy[1]!) }) : name;
}
