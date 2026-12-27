// What the settings offer for Codex and Copilot: on a server an installation and a sign-in from any device, on a
// computer of one's own what was there before. The texts are the keys of src/i18n.
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CodexAgentStatus } from '../../../shared/codex-agent';
import type { CopilotAgentStatus } from '../../../shared/copilot-agent';
import { CodexAccountCard } from './CodexAccountCard';
import { CopilotAccountCard } from './CopilotAccountCard';
import type { CodexSettingsController } from './useCodexSettings';
import type { CopilotSettingsController } from './useCopilotSettings';

const idle = { loading: false, error: null, login: null, loginBusy: false, logoutBusy: false, modelBusy: false, modelError: null, models: [] };
const codex = (status: Partial<CodexAgentStatus>): string => renderToStaticMarkup(
  <CodexAccountCard controller={{ ...idle, status: { installed: true, version: '1.0.0', account: null, ...status } } as unknown as CodexSettingsController} />,
);
const copilot = (status: Partial<CopilotAgentStatus>): string => renderToStaticMarkup(
  <CopilotAccountCard controller={{ ...idle, status: { installed: true, supported: true, authenticated: false, ...status } } as unknown as CopilotSettingsController} />,
);
const buttons = (markup: string): string[] => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((found) => found[1]!);

const idleServer = { serverInstall: { running: false } };
assert.deepEqual(buttons(codex({ installed: false })), ['刷新状态']);
assert.deepEqual(buttons(codex({})), ['浏览器登录', '使用设备代码', '刷新状态']);
assert.deepEqual(buttons(codex({ installed: false, ...idleServer })), ['安装 Codex', '刷新状态']);
assert.deepEqual(buttons(codex(idleServer)), ['使用设备代码', '刷新状态', '更新 Codex'], 'no sign-in that ends at localhost');
assert.deepEqual(buttons(codex({ installed: false, serverInstall: { running: true } })), []);
assert.match(codex({ installed: false, serverInstall: { running: false, error: 'npm error code ENOTFOUND' } }), /role="alert"[^>]*>[^<]*ENOTFOUND/);

const serverSignInCommand = 'docker exec -it abc npx copilot login --device-code';
assert(!copilot({}).includes('docker'));
assert(copilot({ serverSignInCommand }).includes(serverSignInCommand));
assert(!copilot({ serverSignInCommand, authenticated: true }).includes(serverSignInCommand));

console.log('server-programs.verify: ok');
