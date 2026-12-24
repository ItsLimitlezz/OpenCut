// The whole job on the real app in headless Chrome: a real video in, cut, captioned, changed by an agent and
// exported. Once with only a controller, once with only fingers; no mouse, no keyboard, no reaching into the app.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ffmpegBin, ffprobeBin } from '../../server/media-binaries';
import { startHandheldApp, wait } from './handheldApp.verify-support';
import { padHands, playhead, touchHands } from './hands.verify-support';

const FPS = 30;
const LENGTH = 6 * FPS;
const TRIMMED = 3;

interface Turn { messages: { role: string }[] }
/** Answers like a model that is told to delete a clip: look the tool up, call it, say so. */
let doomed = '';
const agent = createServer(async (request: IncomingMessage, response) => {
  let body = '';
  for await (const part of request) body += part;
  const { messages } = JSON.parse(body) as Turn;
  const answers = messages.slice(messages.findLastIndex(({ role }) => role === 'user')).filter(({ role }) => role === 'tool').length;
  const call = [
    { name: 'ToolSearch', arguments: { query: 'edit_item' } },
    { name: 'edit_item', arguments: { deletes: [{ type: 'video', id: doomed }] } },
  ][answers];
  const chunk = (delta: object, finish: string | null) => response.write(`data: ${JSON.stringify({
    id: 'stub', object: 'chat.completion.chunk', created: 1, model: 'stub', choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  chunk(call
    ? { role: 'assistant', tool_calls: [{ index: 0, id: `call-${answers}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
    : { role: 'assistant', content: 'The second clip is gone.' }, null);
  chunk({}, call ? 'tool_calls' : 'stop');
  response.end('data: [DONE]\n\n');
});
await new Promise<void>((resolve) => { agent.listen(0, '127.0.0.1', resolve); });

async function makeVideo(input: 'pad' | 'touch'): Promise<void> {
  const app = await startHandheldApp({
    pad: input === 'pad',
    env: {
      LLM_PROVIDER: 'deepseek', LLM_DEEPSEEK_API_KEY: 'stub', LLM_DEEPSEEK_MODEL: 'deepseek-v4-pro',
      LLM_DEEPSEEK_BASE_URL: `http://127.0.0.1:${(agent.address() as AddressInfo).port}/v1`,
    },
  });
  try {
    const { home, run, until } = app;
    const hands = input === 'pad' ? padHands(app) : touchHands(app);
    const clips = () => run<{ id: string; frames: number }[]>(`[...document.querySelectorAll('[data-timeline-clip]')].map((e) => {
      const [minutes, seconds] = e.getAttribute('aria-label').split(' ').at(-1).split(':');
      return { id: e.dataset.timelineClip, frames: Math.round((Number(minutes) * 60 + Number(seconds)) * ${FPS}) };
    })`);
    const lengths = async () => (await clips()).map(({ frames }) => frames);
    const step = (done: string) => console.log(`  ${input}: ${done}`);
    mkdirSync(join(home, 'Videos'));
    execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=${FPS}`, '-f', 'lavfi', '-i', 'sine=440:r=48000',
      '-t', String(LENGTH / FPS), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-ac', '2', join(home, 'Videos/interview.mp4')]);
    await app.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: home });
    await (input === 'pad' ? app.resize(1920, 1080) : app.resize(1280, 800));
    await app.open('/?ui=handheld');
    await until(`document.querySelector('.cc-window-titlebar')`, 'the project list', 100);
    // A machine set to English; the test names what it chooses in English.
    await run(`localStorage.setItem('cc.locale', 'en')`);
    await app.open('/?ui=handheld&again');
    await until(`document.querySelector('[data-hh-autofocus]')`, 'the project list in English', 100);

    await hands.choose('New Project');
    await until(`document.querySelector('.hh-timeline')`, 'the editor', 100);
    await hands.choose('Drop media here');
    await hands.choose('Videos', '.hh-files');
    await hands.choose('interview.mp4', '.hh-files');
    if (input === 'pad') {
      await hands.choose('Import and add to timeline', '.hh-files');
    } else {
      await hands.choose('Import', '.hh-files');
      if (!await run(`!!document.querySelector('[data-hh-sheet="media"]:not([hidden])')`)) await hands.choose('Media', '.hh-tabs');
      await hands.choose('Manage interview.mp4');
      await hands.choose('Add interview.mp4 to timeline');
      await hands.back();
    }
    await until(`document.querySelector('[data-timeline-clip]')`, 'the clip', 60);
    assert.deepEqual(await lengths(), [LENGTH], 'the whole file is on the timeline');
    step('imported and added');

    await hands.jogTo(3);
    assert.equal(await playhead(app), 3);
    await hands.split();
    await until(`document.querySelectorAll('[data-timeline-clip]').length === 2`, 'the split');
    assert.deepEqual(await lengths(), [90, 90], 'split where the playhead is');
    const [first] = await clips();
    if (input === 'touch') await hands.choose('interview.mp4', '.hh-timeline');
    await hands.trimEnd(TRIMMED);
    await until(`document.querySelector('[data-timeline-clip="${first!.id}"]').getAttribute('aria-label').endsWith('00:02.90')`, 'the trim');
    step('split and trimmed');

    await hands.choose('Captions', '.hh-tabs');
    await hands.choose('Add captions manually');
    await hands.choose('Enter caption text');
    await hands.type('helo');
    await hands.closeKeyboard();
    await hands.choose('Add caption');
    await hands.choose('Edit lines');
    await hands.choose('Caption text');
    await hands.caretLeft();
    await hands.type('l');
    await hands.closeKeyboard();
    await hands.choose('Save');
    await until(`document.querySelector('.cc-caption-track-cue')?.textContent.includes('hello')`, 'the corrected caption');
    await hands.back();
    step('caption corrected');

    doomed = (await clips()).at(-1)!.id;
    const beforeAgent = await lengths();
    await hands.choose('Agent', '.hh-tabs');
    await hands.choose('More tools', '.hh-agent');
    await hands.choose('Settings', '[role=menu]');
    await hands.choose('Ask');
    await hands.leaveMenu();
    await hands.choose('Describe what you want to create', '.hh-agent');
    await hands.type('cut');
    await hands.enter();
    await until(`document.querySelector('.cc-proposal-apply')`, 'the proposal', 60);
    assert.deepEqual(await lengths(), beforeAgent, 'nothing changes before the approval');
    await hands.choose('Apply', '.cc-proposal');
    await until(`document.querySelectorAll('[data-timeline-clip]').length === 1`, 'the accepted change');
    await hands.back();
    await hands.undo();
    await until(`document.querySelectorAll('[data-timeline-clip]').length === 2`, 'the undone change');
    assert.deepEqual(await lengths(), beforeAgent, 'undo brings the clip back as it was');
    step('proposal accepted and undone');

    const [, end] = await run<string[]>(`document.querySelector('.hh-timeline > span').textContent.split(' / 00:')`);
    await hands.choose('Export', '.hh-topbar');
    await hands.choose('480p', '.cc-export-panel');
    await hands.choose('Export video', '.cc-export-panel');
    let file: string | undefined;
    for (const limit = Date.now() + 600_000; !file && Date.now() < limit; await wait(500)) {
      file = readdirSync(home).find((name) => name.endsWith('.mp4'));
      const failure = await run<string>(`document.querySelector('.cc-export-panel [role=alert]')?.textContent ?? ''`);
      // The browser that renders loses its own requests too when the machine's network interfaces change.
      if (failure.includes('A network error occurred')) {
        await hands.choose('Retry', '.cc-export-panel');
        await until(`!document.querySelector('.cc-export-panel [role=alert]')`, 'the next attempt');
      } else assert.equal(failure, '', 'the export runs through');
    }
    assert.ok(file, 'the export arrives in the downloads');
    const probe = JSON.parse(execFileSync(ffprobeBin(), ['-v', 'error', '-show_streams', '-of', 'json', join(home, file)], { encoding: 'utf8' })) as
      { streams: { codec_name: string; width?: number; height?: number; duration: string; nb_frames: string; channels?: number }[] };
    const [video, audio] = probe.streams;
    // 480p of a 16:9 project, in whole and even pixels.
    assert.deepEqual([video!.codec_name, video!.width, video!.height, audio!.codec_name, audio!.channels], ['h264', 864, 486, 'aac', 2]);
    assert.equal(Number(video!.nb_frames), Math.round(Number(end) * FPS), 'as many frames as the timeline has');
    const pixels = execFileSync(ffmpegBin(), ['-v', 'error', '-ss', '1', '-i', join(home, file), '-frames:v', '1', '-vf', 'scale=64:36', '-pix_fmt', 'gray', '-f', 'rawvideo', '-']);
    assert.ok(Math.max(...pixels) - Math.min(...pixels) > 100, 'and shows the picture, not black');
    step(`exported ${end} s`);
  } catch (error) {
    await app.shoot(process.env.HANDHELD_SHOTS, `failed-${input}`);
    throw error;
  } finally {
    await app.close();
  }
}

try {
  const only = process.argv[2];
  if (only !== 'touch') await makeVideo('pad');
  if (only !== 'pad') await makeVideo('touch');
} finally {
  agent.close();
}
console.log('handheld.browser.verify: a video is made with only the controller, and again with only touch');
