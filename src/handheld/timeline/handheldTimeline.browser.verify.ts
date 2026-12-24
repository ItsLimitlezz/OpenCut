// The handheld timeline in headless Chrome, driven by touch events and by the controller API.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, type HeadlessBrowser } from '@remotion/renderer';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import { fetchCodeFor } from '../handheldApp.verify-support';
import type { HarnessWindow } from './handheldTimelineHarness.verify-support';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'occ-hh-timeline-'));
const PAGE = '/__handheld-timeline__';
const server = await createServer({
  configFile: false, envFile: false, root, publicDir: false, cacheDir: join(work, 'vite'), logLevel: 'error', appType: 'custom',
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  plugins: [react(), {
    name: 'handheld-timeline-page',
    configureServer(vite) {
      vite.middlewares.use((request, response, next) => {
        if (request.url?.split('?')[0] !== PAGE) { next(); return; }
        const html = `<!doctype html><html><body><div id="root"></div>
          <script type="module" src="/src/handheld/timeline/handheldTimelineHarness.verify-support.tsx"></script></body></html>`;
        void vite.transformIndexHtml(PAGE, html).then((body) => {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(body);
        }, next);
      });
    },
  }],
});

let browser: HeadlessBrowser | undefined;
try {
  await server.listen();
  const address = server.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  browser = await openBrowser('chrome', { logLevel: 'error' });
  const page = await browser.newPage({
    context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
  });
  // Remotion types only the CDP commands it uses itself.
  const client = page._client();
  const cdp = { send: client.send.bind(client) as unknown as (method: string, params: object) => Promise<{ value: { data: string } }> };
  const run = <T>(source: string): Promise<T> =>
    (page.evaluate as unknown as (source: string) => Promise<T>).call(page, `(async () => { const h = window.harness; ${source} })()`);
  const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** Until the page has nothing left to do: a busy machine takes longer to render than any fixed wait. */
  const settle = async () => {
    await wait(60);
    await run('await new Promise((resolve) => requestIdleCallback(resolve, { timeout: 1000 }));');
  };
  const until = async (source: string, what: string) => {
    for (let i = 0; i < 200; i += 1) {
      if (await run<boolean>(`return !!(${source});`)) return;
      await wait(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  type Point = { x: number; y: number; id?: number };
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Point[], timestamp?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, index) => ({ id: index, ...point })), timestamp });
  const tap = async ({ x, y }: Point) => { await touch('touchStart', [{ x, y }]); await touch('touchEnd', []); await settle(); };
  const drag = async (from: Point[], to: Point[], hold = 120, steps = 8) => {
    // The finger moves 60 times a second by its own clock, however long the machine takes to pass it on.
    const start = Date.now() / 1000 - (steps * 16 + hold) / 1000;
    await touch('touchStart', from, start);
    for (let step = 1; step <= steps; step += 1) {
      await touch('touchMove', from.map((point, index) => ({
        x: point.x + ((to[index]!.x - point.x) * step) / steps, y: point.y + ((to[index]!.y - point.y) * step) / steps,
      })), start + step * 0.016);
      await wait(16);
    }
    await wait(hold);
    await touch('touchEnd', [], start + steps * 0.016 + hold / 1000);
    await wait(80);
  };
  const rect = (selector: string) => run<{ x: number; y: number; width: number; height: number }>(
    `const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };`);
  const center = async (selector: string): Promise<Point> => { const r = await rect(selector); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
  const frame = () => run<number>('return h.shortcuts.getPlayhead();');
  const seek = async (to: number) => { await run(`h.shortcuts.seekTo(${to});`); await settle(); };
  const item = (id: string) => run<{ startFrame: number; durationInFrames: number; srcInFrame: number }>(
    `const i = h.state.items.find((x) => x.id === ${JSON.stringify(id)}); return { startFrame: i.startFrame, durationInFrames: i.durationInFrames, srcInFrame: i.srcInFrame };`);
  const shoot = async (name: string) => {
    if (!process.env.HH_SHOTS) return;
    const { value } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(process.env.HH_SHOTS, `${name}.png`), Buffer.from(value.data, 'base64'));
  };

  await fetchCodeFor(page, `http://127.0.0.1:${address.port}`);
  await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto({ url: `http://127.0.0.1:${address.port}${PAGE}`, timeout: 120_000 });
  await until('h?.shortcuts && h.control', 'the timeline to mount');
  await wait(300);
  await shoot('start');

  // ── fixed playhead and bounded DOM ────────────────────────────────────────
  const playheadX = (await center('[data-handheld-playhead]')).x;
  assert.equal(playheadX, 640, 'the playhead is centred');
  for (const at of [0, 90_000, 179_999]) {
    await seek(at);
    const count = await run<number>(`return document.querySelectorAll('[data-timeline-clip]').length;`);
    assert.ok(count > 5 && count < 80, `3000 clips, ${count} in the DOM at frame ${at}`);
    assert.equal((await center('[data-handheld-playhead]')).x, 640);
    const under = await rect(`[data-timeline-clip="V1-${Math.floor(at / 90)}"]`);
    assert.ok(under.x <= 641 && under.x + under.width >= 639, `the clip at frame ${at} is under the playhead`);
  }

  // ── playback paints without React ─────────────────────────────────────────
  await seek(9_000);
  await run('h.player.play(); h.commits = 0;');
  await wait(1500);
  const played = await run<{ commits: number; frame: number }>('const r = { commits: h.commits, frame: h.shortcuts.getPlayhead() }; h.player.pause(); return r;');
  assert.ok(played.frame > 9_020, `the player ran: ${played.frame}`);
  assert.ok(played.commits <= 3, `${played.frame - 9_000} frames played with ${played.commits} React commits`);

  // ── one finger scrubs from anywhere, also off a clip ──────────────────────
  await seek(9_000);
  const lane = await center('[data-timeline-clip="V1-100"]');
  await run('h.commits = 0;');
  await drag([{ x: 700, y: lane.y }], [{ x: 500, y: lane.y }]);
  const scrubbed = await frame();
  assert.ok(Math.abs(scrubbed - (9_000 + 175 / 1.2)) <= 25, `200 px at 1.2 px per frame: ${scrubbed}`);
  assert.equal(await run('return h.state.selectedId;'), null, 'a scrub does not select what it started on');
  assert.ok(await run<number>('return h.commits;') <= 3, 'scrubbing paints without React');
  assert.equal(await run('return h.shortcuts.isPlaying();'), false);
  await drag([{ x: 900, y: lane.y }], [{ x: 500, y: lane.y }], 0, 4);
  const flicked = await frame();
  await wait(400);
  assert.ok(await frame() > flicked + 5, 'a flick keeps gliding');
  await touch('touchStart', [{ x: 700, y: lane.y }]);
  const caught = await frame();
  await wait(200);
  assert.ok(Math.abs(await frame() - caught) <= 1, 'touching stops the glide');
  await touch('touchEnd', []);
  await settle();
  assert.equal(await run('return h.state.selectedId;'), null, 'and does not select the clip it lands on');

  // The Steam Deck trackpads are a mouse.
  const mouse = (type: string, x: number, y = lane.y) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 });
  await seek(9_000);
  await mouse('mousePressed', 700);
  for (let x = 690; x >= 600; x -= 10) await mouse('mouseMoved', x);
  await wait(80);
  await mouse('mouseReleased', 600);
  await settle();
  assert.ok(await frame() > 9_050, 'a mouse drag scrubs too');
  assert.equal(await run('return h.state.selectedId;'), null, 'and its release is not a click on the clip');
  const pressY = 502;
  await mouse('mousePressed', 640, pressY);
  await mouse('mouseMoved', 640, pressY - 5);
  await mouse('mouseReleased', 640, pressY - 5);
  await seek(9_000);
  await drag([{ x: 700, y: lane.y }], [{ x: 500, y: lane.y }]);
  assert.ok(await frame() > 9_050, 'a press released outside the timeline does not leave it stuck');

  const seekQuickly = await run<string>(`for (let i = 0; i < 7; i += 1) h.shortcuts.seekTo(9_000 + i);
    return document.querySelector('.hh-timeline > span').textContent;`);
  assert.match(seekQuickly, /^05:00\.20 /, 'the timecode shows the frame that fast steps end on');
  assert.ok(await run(`return !document.querySelector('[data-timeline-clip]').dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));`), 'a long press does not open the browser menu');

  // ── two fingers: pinch around the playhead, pan the tracks ────────────────
  await seek(9_045);
  const clipWidth = async () => (await rect('[data-timeline-clip="V1-100"]')).width;
  const before = await clipWidth();
  await drag([{ x: 600, y: 600 }, { x: 700, y: 600 }], [{ x: 500, y: 600 }, { x: 800, y: 600 }]);
  await wait(300);
  const after = await clipWidth();
  assert.ok(after / before > 2.5 && after / before < 3.3, `spreading 100 → 300 px triples the scale: ${after / before}`);
  assert.ok(Math.abs((await center('[data-timeline-clip="V1-100"]')).x - 640) < 4, 'the frame under the playhead stays there');
  assert.equal(await frame(), 9_045, 'a pinch does not move the playhead');
  assert.doesNotMatch(await run<string>(`return document.querySelector('[data-handheld-track]').parentElement.style.transform;`), /scaleX\(1\.|scaleX\(0/, 'the live scale is settled');
  const top = (await rect('[data-handheld-track="V1"]')).y;
  await drag([{ x: 600, y: 680 }, { x: 700, y: 680 }], [{ x: 600, y: 600 }, { x: 700, y: 600 }]);
  const panned = (await rect('[data-handheld-track="V1"]')).y - top;
  assert.ok(panned < -60, `two fingers pan the tracks: ${panned}`);
  assert.equal(await clipWidth(), after, 'panning does not zoom');
  await run('h.control.scrollTracks(-500);');
  assert.equal((await rect('[data-handheld-track="C1"]')).y, 500 + 44, 'track scroll stops at the first track');

  // ── selecting, edge handles and the trim bar ──────────────────────────────
  await tap(await center('[data-timeline-clip="V2-50"]'));
  assert.equal(await run('return h.state.selectedId;'), 'V2-50');
  for (const edge of ['left', 'right']) {
    const handle = await rect(`[data-edge="${edge}"]`);
    assert.ok(handle.width >= 44 && handle.height >= 44, `${edge} handle is ${handle.width}x${handle.height}`);
  }
  await shoot('selected');
  const original = await item('V2-50');
  await tap(await center('[data-edge="right"]'));
  assert.ok(await run(`return !!document.querySelector('[data-trim-bar]');`), 'tapping a handle opens the trim');
  assert.equal(await frame(), original.startFrame + 89, 'the viewer shows the last frame of the clip');
  const small = await run<string[]>(`return [...document.querySelectorAll('[data-trim-bar] button')]
    .filter((b) => b.getBoundingClientRect().width < 44 || b.getBoundingClientRect().height < 44).map((b) => b.outerHTML);`);
  assert.deepEqual(small, []);
  await run('h.trims.length = 0; h.control.nudge(1); h.control.nudge(1); h.control.nudge(1);');
  await settle();
  await shoot('trimming');
  assert.deepEqual(await run('return h.trims.map((d) => d.deltaF);'), [1, 2, 3], 'three presses before a render all count');
  const shown = await rect('[data-timeline-clip="V2-50"]');
  assert.deepEqual(await item('V2-50'), original, 'the project is untouched while trimming');
  await run('h.control.cancel();');
  await settle();
  assert.equal(await run('return h.trims.at(-1);'), null);
  assert.ok(shown.width > (await rect('[data-timeline-clip="V2-50"]')).width + 5, 'the preview showed the longer clip');
  assert.deepEqual(await item('V2-50'), original, 'cancelling leaves the clip alone');
  await run(`h.control.beginTrim('left'); h.control.nudge(-1); h.control.nudge(-1); h.control.commit();`);
  await settle();
  assert.deepEqual(await item('V2-50'), { startFrame: 8_998, durationInFrames: 92, srcInFrame: 100 });
  await run('h.undo();');
  await settle();
  assert.deepEqual(await item('V2-50'), original, 'one undo takes the whole trim back');

  // ── dragging a handle commits on release, and only one step ───────────────
  await seek(9_030);
  const handle = await center('[data-edge="left"]');
  await drag([handle], [{ x: handle.x + 60, y: handle.y }]);
  const dragged = await item('V2-50');
  assert.ok(dragged.startFrame > original.startFrame + 5 && dragged.startFrame < 9_030, `trimmed to ${dragged.startFrame}`);
  assert.equal(dragged.startFrame + dragged.durationInFrames, original.startFrame + original.durationInFrames);
  assert.equal(await run(`return !!document.querySelector('[data-trim-bar]');`), false);
  await run('h.undo();');
  await settle();
  assert.deepEqual(await item('V2-50'), original);

  // The clip can be deleted by the agent or an undo while its handle is held.
  const held = await center('[data-edge="left"]');
  await touch('touchStart', [held]);
  await touch('touchMove', [{ x: held.x + 30, y: held.y }]);
  await touch('touchMove', [{ x: held.x + 40, y: held.y }]);
  await run(`h.remove('V2-50');`);
  await settle();
  assert.equal(await run('return h.trims.at(-1);'), null, 'the trim ends with its clip');
  await touch('touchEnd', []);
  await run('h.undo();');
  await settle();
  assert.deepEqual(await item('V2-50'), original);
  await tap(await center('[data-timeline-clip="V2-50"]'));
  await tap(await center('[data-edge="right"]'));
  assert.ok(await run(`return !!document.querySelector('[data-trim-bar]');`), 'and the handles still work');
  await run('h.control.cancel();');

  // ── the controller path: focus, split, shuttle ──────────────
  await run(`document.querySelector('[data-edge="left"]').focus(); document.activeElement.click();`);
  await settle();
  assert.equal(await run('return h.trims.at(-1).mode;'), 'trim-left', 'A on a focused edge enters trim');
  await run('h.control.cancel();');
  const far = await run<string>(`const clips = [...document.querySelectorAll('[data-timeline-clip^="V1-"]')];
    clips.find((c) => c.getBoundingClientRect().left < 640).focus(); clips.at(-1).focus(); return clips.at(-1).dataset.timelineClip;`);
  await wait(100);
  const focused = await rect(`[data-timeline-clip="${far}"]`);
  assert.ok(focused.x <= 641 && focused.x + focused.width > 0, 'focusing a clip past the edge brings it in');
  const scrolled = () => run<boolean>(`return [...document.querySelectorAll('.hh-timeline, .hh-timeline *')].some((el) => el.scrollLeft || el.scrollTop);`);
  assert.equal(await scrolled(), false, 'focusing a clip does not scroll it out from under the playhead');
  const pxPerFrame = (await rect(`[data-timeline-clip="${far}"]`)).width / (await item(far)).durationInFrames;
  await seek(await frame() + 300);
  assert.ok(await run(`return !!document.querySelector('[data-timeline-clip="${far}"]');`), 'the clip is off screen but still rendered');
  assert.ok(await run('return document.activeElement === document.body;'), 'focus does not stay on a clip that left the screen');
  await seek(Math.round(12_000 - 720 / pxPerFrame));
  assert.ok((await rect('[aria-label$=": Later"]')).x > 1_280, 'the marker is rendered just past the edge');
  await run(`document.querySelector('[aria-label$=": Later"]').focus();`);
  assert.equal(await scrolled(), false, 'neither does focusing a marker');
  await seek(90_000);
  await run(`document.querySelector('[data-timeline-clip="V1-997"]').focus();`);
  await settle();
  assert.equal(await frame(), 90_000, 'focus restored from outside does not seek');

  await run('h.shortcuts.selectAfterPlayhead();');
  await tap({ x: 1_270, y: 560 });
  await seek(90_045);
  const clips = await run<number>('return h.state.items.length;');
  await run('h.control.split();');
  await settle();
  assert.equal(await run('return h.state.items.length;'), clips + 1, 'split works without selecting the clip first');

  await run('h.control.shuttle(0.5);');
  await wait(300);
  await run('h.rerender();');
  await wait(300);
  const shuttled = await frame();
  assert.ok(shuttled > 90_045 + 20 && shuttled < 90_045 + 80, `half pressure runs at twice speed through a re-render: ${shuttled}`);
  await run('h.control.shuttle(0);');
  const stopped = await frame();
  await wait(150);
  assert.equal(await frame(), stopped, 'letting go stops it');

  // ── captions and markers are reachable ────────────────────────────────────
  await seek(30);
  await run('h.control.scrollTracks(-500);');
  await tap(await center('.cc-caption-track-cue'));
  assert.equal(await run('return h.captions[0]?.cueId;'), 'cue');
  await run(`h.control.scrollTracks(500); document.querySelector('[data-timeline-clip="V1-0"]').focus();
    document.querySelector('.cc-caption-track-cue').focus();`);
  await settle();
  assert.ok((await rect('.cc-caption-track-cue')).y >= 544, 'focusing a caption scrolls its track into view');
  // Catch a glide without lifting into a click, then open the marker editor from the keyboard.
  await drag([{ x: 700, y: lane.y }], [{ x: 500, y: lane.y }], 0, 4);
  await drag([{ x: 500, y: lane.y }], [{ x: 640, y: lane.y }]);
  await run('h.shortcuts.addMarker(true);');
  await until(`document.querySelector('[role="dialog"]')`, 'the marker editor');
  await tap(await center('[role="dialog"] span + button'));
  assert.ok(await run(`return !document.querySelector('[role="dialog"]');`), 'the marker editor answers a tap after a glide');
  await run('h.undo();');
  await seek(30);
  await tap(await center('[aria-label$=": Beat"]'));
  assert.ok(await run(`return !!document.querySelector('[role="dialog"] textarea');`), 'a marker opens its editor');
  await run(`document.querySelector('[role="dialog"] textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
  await settle();
  assert.ok(await run(`return !document.querySelector('[role="dialog"]');`), 'and Escape closes it');

  for (const [width, height] of [[1280, 800], [1536, 864], [1920, 1080]] as const) {
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await wait(150);
    assert.equal((await center('[data-handheld-playhead]')).x, width / 2);
    assert.ok(Math.abs(await run<number>(`return document.querySelector('[data-timeline-clip="V1-0"]').getBoundingClientRect().left;`)
      - (width / 2 - 30 * (after / 90))) < 2, `content follows the centre at ${width}`);
    assert.ok(await run(`return document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight;`));
    await shoot(`${width}x${height}`);
  }

  // ── zoomed all the way out ────────────────────────────────────────────────
  await seek(90_000);
  await run('h.shortcuts.fitToView();');
  await wait(1500);
  const blocks = await run<number>(`return document.querySelectorAll('[data-handheld-track] *').length;`);
  assert.ok(blocks < 900, `slivers share elements: ${blocks} for the whole timeline`);
  await run('h.control.shuttle(1);');
  await wait(500);
  await run('h.control.shuttle(0);');
  assert.ok(await frame() > 94_000, `a full trigger gets across a long project in seconds: ${await frame()}`);
  await seek(90_000);
  await run('h.control.zoomBy(5);');
  await until(`document.querySelector('[data-timeline-clip="V1-1000"]')`, 'clips to be drawn one by one again');
  const perFrame = (await rect('[data-timeline-clip="V1-1001"]')).x - (await rect('[data-timeline-clip="V1-1000"]')).x;
  assert.ok(perFrame < 18, `the clips are narrow here: ${perFrame}`);
  assert.ok(Math.abs((await rect('[data-timeline-clip="V1-1000"]')).width - perFrame) < 0.5, 'a narrow clip is drawn at its real width');

  // ── an empty project has no player ────────────────────────────────────────
  await page.goto({ url: `http://127.0.0.1:${address.port}${PAGE}?empty`, timeout: 120_000 });
  await until('h?.shortcuts && h.control', 'the empty timeline to mount');
  await run(`const c = h.control; c.split(); c.beginTrim('left'); c.nudge(1); c.commit(); c.cancel(); c.zoomBy(2); c.shuttle(1); h.shortcuts.fitToView();`);
  await drag([{ x: 700, y: 600 }], [{ x: 500, y: 600 }], 0, 4);
  await wait(200);
  assert.equal(await frame(), 0, 'there is nowhere to go');
  assert.ok(await run(`return !!document.querySelector('.hh-timeline') && !h.trims.length;`));
  console.log(`handheldTimeline.browser.verify: ok (${played.frame - 9_000} frames played in ${played.commits} commits)`);
} finally {
  await browser?.close({ silent: true });
  await server.close();
  rmSync(work, { recursive: true, force: true });
}

export type { HarnessWindow };
