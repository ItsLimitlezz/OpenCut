// tMessage()/tName(): finished Chinese texts are translated where they are shown, and what
// a person typed, stored or named stays exactly as it was.
// npx tsx src/i18n/message.verify.ts
import assert from 'node:assert/strict';
import { ensureLocaleDict, setLocale } from './locale';
import { errorText, tMessage, tName } from './message';

setLocale('zh');
assert.equal(tMessage('+2 片段 · 1 处改动'), '+2 片段 · 1 处改动', 'Chinese readers see the source text');
assert.equal(tName('序列 2'), '序列 2');

setLocale('en');
await ensureLocaleDict('en');

// A proposal card: title, actions, impact.
assert.equal(tMessage('Agent 编辑提案'), 'Agent edit proposal');
assert.equal(tMessage('1 处改动'), '1 change');
assert.equal(tMessage('+2 片段 · 3 处改动'), '+2 clips · 3 changes');

// Values stay in place, a message inside a message is translated too.
assert.equal(
  tMessage('服务端任务未能启动：无法保存工程，Agent 改动未应用。请检查本地存储后重试。'),
  'The task could not start: The project could not be saved, so the Agent changes were not applied. Check your storage and try again.',
);
assert.equal(tMessage('工程包媒体大小不匹配: 我的视频.mp4'), 'This media in the project file has the wrong size: 我的视频.mp4');
assert.equal(tMessage('连接成功 · 鉴权通过 · 已读取 12 个模型 · 87ms'), 'Connected · key accepted · 12 models found · 87ms');
assert.equal(tMessage('没有词条的一句话'), '没有词条的一句话', 'an unknown text stays as it is');
assert.equal(tMessage('总共 3 个模型'), '总共 3 个模型', 'a count does not claim the end of a longer sentence');
assert.equal(errorText(new Error("Error invoking remote method 'x': Error: 所选导出目录不可用")), 'The chosen export folder is not available');
assert.equal(errorText('plain English'), 'plain English');

// Names the editor gave follow the language; names a person chose do not.
assert.equal(tName('序列 2'), 'Sequence 2');
assert.equal(tName('序列 2 副本'), 'Sequence 2 copy');
assert.equal(tName('纯色'), 'Solid');
assert.equal(tName('时间线'), '时间线', 'a clip called "时间线" keeps its name although the interface has that word');
assert.equal(tName('夏天的海'), '夏天的海');

// Another language uses its own words, and English where it has none.
setLocale('ko');
await ensureLocaleDict('ko');
assert.equal(tMessage('1 处改动'), '변경 1개');
assert.equal(tMessage('导出文件为空'), 'The exported file is empty');

console.log('message.verify: finished texts are translated on display, names and unknown texts stay untouched');
