// "Import from a link" on the real app in headless Chrome: with only a controller, with only fingers, and in the
// desktop layout. A small program stands in for yt-dlp and a local server for the internet.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { PUBLIC_ADDRESS, readNotes, startInternet, writeProgram } from '../../server/link-import/test-support';
import { ffmpegBin } from '../../server/media-binaries';
import { YT_DLP_VERSION } from '../../shared/yt-dlp-release';
import { startHandheldApp, wait } from './handheldApp.verify-support';
import { padHands, touchHands } from './hands.verify-support';

const folder = mkdtempSync(join(tmpdir(), 'occ-link-import-'));
const notes = join(folder, 'notes');
const clip = join(folder, 'clip.mp4');
execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30', '-f', 'lavfi', '-i', 'sine=440:r=48000',
  '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-movflags', '+faststart', clip]);
const mp4 = readFileSync(clip);
const poster = join(folder, 'poster.jpg');
execFileSync(ffmpegBin(), ['-v', 'error', '-i', clip, '-frames:v', '1', poster]);

const site = `http://${PUBLIC_ADDRESS}`;
const film = {
  id: 'film', title: 'A walk by the sea', duration: 75, extractor_key: 'Example', thumbnail: `${site}/poster.jpg`,
  formats: [
    { url: `${site}/sound.m4a`, ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', filesize: 40_000, protocol: 'http' },
    ...[720, 1080, 2160].map((height) => ({
      url: `${site}/clip.mp4`, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', width: height * 16 / 9, height, filesize: mp4.length, protocol: 'http',
    })),
  ].slice(-3),
};
/** Half of the file comes at once. The rest never comes while `holds`. */
let held: ServerResponse[] = [];
let holds = true;
const internet = await startInternet((req, res) => {
  const isProgram = !req.headers['user-agent']?.startsWith('openchatcut');
  if (req.url === '/poster.jpg') return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(readFileSync(poster));
  if (req.url === '/clip.mp4') {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': mp4.length });
    if (!holds) return res.end(mp4);
    held.push(res);
    return res.write(mp4.subarray(0, mp4.length / 2));
  }
  if (!isProgram) return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
  return res.writeHead(200).end(JSON.stringify(req.url === '/film' ? film : { error: '[example] 1: Private video. Sign in if you were invited' }));
});

const DIALOG = '[role="dialog"].cc-mobile-upload-dialog';
const text = `document.querySelector('${DIALOG}')?.innerText`;
/** Text and targets that are too small for a 7-inch screen, in px of the 1280 px canvas. */
const TOO_SMALL = `(() => {
  const scale = Math.max(1, innerWidth / 1280), found = [];
  for (const e of document.querySelectorAll('${DIALOG} *')) {
    const r = (e.closest('label') ?? e).getBoundingClientRect();
    if (!e.checkVisibility() || r.width < 2) continue;
    if ([...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && parseFloat(getComputedStyle(e).fontSize) * e.currentCSSZoom / scale < 12.99) found.push('text ' + e.textContent);
    if (e.matches('button, input') && (r.width / scale < 43.5 || r.height / scale < 43.5)) found.push('target ' + r.width + 'x' + r.height + ' ' + (e.textContent || e.value));
    if (r.right > innerWidth || r.left < 0) found.push('outside ' + e.textContent);
  }
  return found;
})()`;

async function tryWith(input: 'pad' | 'touch' | 'desktop'): Promise<void> {
  const app = await startHandheldApp({
    pad: input === 'pad',
    env: { PROXY_URL: internet.proxyUrl, OPENCHATCUT_YTDLP_BUILTIN: writeProgram(join(folder, `yt-dlp-${input}`), YT_DLP_VERSION, notes) },
  });
  const { cdp, press, run, until } = app;
  const hands = input === 'pad' ? padHands(app) : touchHands(app);
  const choose = (name: string) => hands.choose(name, DIALOG);
  const shoot = (name: string) => app.shoot(process.env.SHOTS, `${input}-${name}`);
  const paste = async (link: string) => {
    await cdp.send('Input.insertText', { text: link });
    if (await run(`!!document.querySelector('.hh-osk')`)) await hands.closeKeyboard();
  };
  const layout = input === 'desktop' ? '/?ui=desktop' : '/?ui=handheld';
  try {
    await (input === 'pad' ? app.resize(1920, 1080) : app.resize(1280, 800));
    await app.open(layout);
    await until(`document.querySelector('.cc-window-titlebar')`, 'the project list', 100);
    await run(`localStorage.setItem('cc.locale', 'en')`);
    await app.open(`${layout}&again`);
    await until(`document.body.innerText.includes('New Project')`, 'the project list in English', 100);
    await hands.choose('New Project');
    if (input === 'desktop') {
      await until(`document.querySelector('.cc-media-icon[aria-label="More actions"]')`, 'the editor', 100);
      await hands.choose('More actions', '.cc-library-panel');
      await hands.choose('Links, NAS, SMB and cloud drives', '.cc-media-popover');
    } else {
      await until(`document.querySelector('.hh-timeline')`, 'the editor', 100);
      await hands.choose('Media', '.hh-tabs');
      await hands.choose('Import from a link', '.hh-sheet-head');
    }
    await until(text, 'the dialog');
    await until(`${text}.includes('yt-dlp ${YT_DLP_VERSION}')`, 'the version of yt-dlp');
    assert.match(await run(text), /Only download what you own or are allowed to use\./);
    await shoot('1-empty');
    if (input === 'desktop') assert.match(await run(text), /Mount a NAS or SMB share/);
    else assert.deepEqual(await run(TOO_SMALL), []);

    // ── A page that keeps its video to itself ──
    if (input === 'pad') assert.equal(await run(`document.activeElement.type`), 'url', 'the controller starts at the link');
    else await run(`document.querySelector('${DIALOG} [type=url]').focus()`);
    await paste(`${site}/private`);
    await choose('Continue');
    await until(`document.querySelector('${DIALOG} [role=alert]')`, 'the refusal', 60);
    assert.equal(await run(`document.querySelector('${DIALOG} [role=alert]').textContent`), 'This video is private or was removed.');
    await shoot('2-private');
    if (input !== 'desktop') assert.deepEqual(await run(TOO_SMALL), []);

    // ── What it is, and in which quality ──
    await run(`(() => { const field = document.querySelector('${DIALOG} [type=url]'); field.focus(); field.select(); })()`);
    await paste(`${site}/film`);
    await choose('Continue');
    await until(`${text}.includes('A walk by the sea')`, 'the page', 60);
    await until(`document.querySelector('${DIALOG} img').naturalWidth === 640`, 'the picture');
    assert.match(await run(text), /Example · 1:15/);
    assert.deepEqual(await run(`[...document.querySelectorAll('${DIALOG} fieldset label')].map((label) => label.innerText.split('\\n')[0] + (label.querySelector('input').checked ? ' *' : ''))`),
      ['Best quality (2160p)', '1080p *', '720p', 'Only the sound']);
    await shoot('3-page');
    if (input !== 'desktop') assert.deepEqual(await run(TOO_SMALL), []);
    assert.equal(await run(`document.activeElement.value`), '1080p', 'the choice has the focus');
    if (input === 'pad') await press('down', 'a');
    else {
      const { x, y } = await run<{ x: number; y: number }>(`(() => { const { x, y } = document.querySelector('${DIALOG} label:has([value="720p"]) span').getBoundingClientRect(); return { x: x + 5, y: y + 5 }; })()`);
      await app.touch('touchStart', [{ x, y }]);
      await app.touch('touchEnd', []);
    }
    assert.equal(await run(`document.querySelector('${DIALOG} fieldset :checked').value`), '720p');

    // ── Stopped half way, and once more to the end ──
    await choose('Download and import');
    await until(`document.querySelector('${DIALOG} progress')?.value > 0`, 'the progress', 60);
    assert.match(await run(text), /Downloading…\s*\d+% · 0\.\d MB/);
    await shoot('4-progress');
    if (input !== 'desktop') assert.deepEqual(await run(TOO_SMALL), []);
    if (input === 'pad') await hands.back();
    else await choose('Cancel');
    await until(`!document.querySelector('${DIALOG} progress')`, 'the end of the download');
    assert.match(await run(text), /A walk by the sea/, 'the choices are still there');
    assert.equal(await run(`document.querySelector('${DIALOG} [role=alert]')`), null, 'what somebody stops is no error');
    for (const end = Date.now() + 20_000; !held.every(({ destroyed }) => destroyed); await wait(100)) assert.ok(Date.now() < end, 'the program goes on');
    holds = false;
    await choose('Download and import');
    await until(`!document.querySelector('${DIALOG}')`, 'the import', 90);
    await until(`document.querySelector('.cc-library-panel').innerText.includes('A walk by the sea')`, 'the video in the library', 60);
    await wait(500);
    await shoot('5-library');
    if (input !== 'desktop') {
      // A note about missing models can come in above the video at this moment, and move it away from under the finger.
      for (let missed = 0, isOpen = false; !isOpen; missed += 1) {
        assert.ok(missed < 3, 'the menu of the video does not open');
        await hands.choose('Manage A walk by the sea', '.cc-library-panel');
        isOpen = await until(`document.querySelector('.cc-asset-menu-portal')`, 'the menu', 5).then(() => true, () => false);
      }
      await until(`[...document.querySelectorAll('.cc-asset-menu-portal button')].some((button) => button.textContent === 'Open source page')`, 'the way to the source');
    }
    assert.ok(readNotes(notes).some(({ args }) => args?.some((arg) => arg.startsWith('lang,res:720'))), 'the chosen quality');
    console.log(`  ${input}: ok`);
  } catch (error) {
    await shoot('failed').catch(() => undefined);
    // In the message, because a test run shows only the end of what is printed.
    if (error instanceof Error) error.message += `\n${input}: the dialog says ${JSON.stringify(await run(text).catch(String))}, and the program got ${JSON.stringify(readNotes(notes).map(({ args }) => args?.slice(-3)))}`;
    throw error;
  } finally {
    held = [];
    holds = true;
    await app.close();
  }
}

try {
  for (const input of ['pad', 'touch', 'desktop'] as const) if (!process.argv[2] || process.argv[2] === input) await tryWith(input);
  console.log('linkImport.browser.verify: ok');
} finally {
  internet.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit();
