import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Checks what electron-builder makes of the config; building the installers needs its downloads.
const require = createRequire(import.meta.url);
const { LinuxTargetHelper } = require('app-builder-lib/out/targets/LinuxTargetHelper.js') as {
  LinuxTargetHelper: { prototype: { computeDesktopEntry(options: unknown, exec: string, extra: unknown): Promise<string> } };
};
const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js') as {
  validateConfiguration(config: unknown, log: { add(): void; isEnabled: boolean }): Promise<void>;
};
interface BuilderConfig {
  nsis: { include: string };
  linux: Record<string, unknown>;
  mac: unknown;
}
const { default: config } = await import(
  new URL('../config/electron-builder.config.mjs', import.meta.url).href
) as { default: BuilderConfig };
await validateConfiguration(config, { add: () => undefined, isEnabled: false });

// ── Linux: the menu entry offers "CTD Edit Studio Handheld" ──
const { desktopName } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { desktopName: string };
const entry = await LinuxTargetHelper.prototype.computeDesktopEntry.call({
  packager: {
    appInfo: { productName: 'CTD Edit Studio', description: '' },
    config,
    executableName: 'openchatcut',
    fileAssociations: [],
    info: { metadata: { desktopName } },
    platformSpecificBuildOptions: config.linux,
  },
  getDescription: () => '',
}, config.linux, 'AppRun --no-sandbox %U', {});
const [mainGroup, actionGroup] = entry.split('\n[Desktop Action handheld]\n');
assert.ok(actionGroup, 'the desktop entry needs the action group');
assert.match(mainGroup, /^Actions=handheld;$/m, 'desktops ignore an action group that Actions does not list');
assert.match(actionGroup, /^Name=CTD Edit Studio Handheld$/m);
const mainExec = /^Exec=(.*) %U$/m.exec(mainGroup)?.[1];
assert.ok(actionGroup.split('\n').includes(`Exec=${mainExec} --handheld`), 'the action starts the app like the main entry does');

// ── Windows: the shortcut passes the flag and goes away on a real uninstall only ──
const nsis = readFileSync(new URL(`../${config.nsis.include}`, import.meta.url), 'utf8');
const macro = (name: string): string => {
  const body = new RegExp(`^!macro ${name}\\n([\\s\\S]*?)^!macroend`, 'm').exec(nsis)?.[1];
  assert.ok(body, `electron-builder calls the ${name} macro`);
  return body;
};
assert.match(nsis, /^!define HANDHELD_LINK "\$SMPROGRAMS\\CTD Edit Studio Handheld\.lnk"$/m);
assert.match(macro('customInstall'), /CreateShortCut "\$\{HANDHELD_LINK\}" "\$appExe" "--handheld"/);
assert.match(macro('customUnInstall'), /\$\{ifNot\} \$\{isKeepShortcuts\}\s+Delete "\$\{HANDHELD_LINK\}"\s+\$\{endIf\}/);

console.log('handheld-packaging.verify: Linux desktop action and Windows shortcut OK');
