// The page of a server says something else where a text is only true on the person's own computer. The page
// knows once whether it belongs to a server, so the languages that are loaded after that are the server's.
// npx tsx src/i18n/onServer.verify.ts
import assert from 'node:assert/strict';

const ORIGINAL = '本机连不上该服务（可能需代理）';
const PATTERN = '{provider} is not configured. Set {key} in .env.local or 设置面板.';
const LANGUAGES = ['en', 'it', 'ko', 'ru', 'th', 'zh'] as const;

Object.assign(globalThis, {
  localStorage: { getItem: () => 'en', setItem() {} },
  document: { documentElement: { lang: 'en' } },
});
const { ensureLocaleDict, setLocale, t } = await import('./locale.ts');
const { tMessage } = await import('./message.ts');
const { EN } = await import('./dict/en/index.ts');
const missingKey = 'Mistral is not configured. Set MISTRAL_API_KEY in .env.local and restart.';

// ── the person's own computer: nothing changes ──────────────────────────────
await ensureLocaleDict('en');
setLocale('en');
assert.equal(t(ORIGINAL), EN[ORIGINAL]);
assert.equal(tMessage(missingKey), missingKey);

// ── a server ────────────────────────────────────────────────────────────────
const user = { id: 'u1', login: 'vera', name: 'Vera', isAdmin: true };
Object.assign(document, { querySelector: () => ({ getAttribute: () => JSON.stringify({ user }) }) });
const texts = Object.fromEntries(await Promise.all(LANGUAGES.map(async (language) => (
  [language, (await import(`./dict/${language}/onServer.ts`)).default as Record<string, string>] as const))));
for (const language of LANGUAGES) {
  assert.deepEqual(Object.keys(texts[language]!), Object.keys(texts.en!), `${language} has the same texts as English`);
  if (language === 'en') continue; // Loaded above, for the other page.
  await ensureLocaleDict(language);
  setLocale(language);
  assert.equal(t(ORIGINAL), texts[language]![ORIGINAL], language);
  assert.equal(tMessage(ORIGINAL), texts[language]![ORIGINAL], `${language}: an error that arrives finished`);
}
// Whoever changes an original has to look at what a server says instead. A lost pair would show the wrong one.
const lost = Object.keys(texts.en!).filter((key) => !(key in EN));
assert.deepEqual(lost, [], 'every text for a server replaces one that exists');
assert.equal(tMessage(missingKey), 'Mistral is not configured. Set MISTRAL_API_KEY in Settings.');
setLocale('ko');
assert.equal(tMessage('Fal.ai is not configured. Set FAL_KEY in .env.local or 设置面板.'),
  texts.ko![PATTERN]!.replace('{provider}', 'Fal.ai').replace('{key}', 'FAL_KEY'));

console.log(`onServer.verify: ${Object.keys(texts.en!).length} texts in ${LANGUAGES.length} languages`);
