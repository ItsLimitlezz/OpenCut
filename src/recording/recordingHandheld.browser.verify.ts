// Recording in the handheld layout in headless Chrome, once with only a controller and once with only fingers. The
// camera, the microphone and the screen are made up by Chrome.
import assert from 'node:assert/strict';
import type { TimelineState } from '../editor/types';
import { startHandheldApp, tooSmall, wait } from '../handheld/handheldApp.verify-support';
import { padHands, touchHands } from '../handheld/hands.verify-support';

const DIALOG = '.cc-record-dialog';
const BAR = '.cc-record-bar';
const COUNTDOWN = '.cc-record-countdown';

async function tryWith(input: 'pad' | 'touch', width: number, height: number): Promise<void> {
  const app = await startHandheldApp({
    pad: input === 'pad',
    browserFlags: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=device-count=2', '--autoplay-policy=no-user-gesture-required',
      '--auto-select-tab-capture-source-by-title=CTD Edit Studio',
    ],
  });
  const { press, run, until } = app;
  const hands = input === 'pad' ? padHands(app) : touchHands(app);
  const shoot = (name: string) => app.shoot(process.env.SHOTS, `${input}-${name}`);
  const fits = async (within: string) => assert.deepEqual(await run(tooSmall(within)), [], `${within} fits a hand`);
  const timeline = () => run<TimelineState>(`import('/src/persist/projectStore.ts').then(async ({ loadProject }) => {
    const doc = await loadProject(decodeURIComponent(location.hash.split('/')[2].split('?')[0]));
    return doc.timelines.find(({ id }) => id === doc.activeTimelineId);
  })`);
  const openDialog = async () => {
    await hands.choose('Media', '.hh-tabs');
    await hands.choose('Record', '.hh-sheet-head');
    await until(`document.querySelector('${DIALOG}')`, 'the dialog');
  };
  try {
    await app.resize(width, height);
    await app.open('/?ui=handheld');
    await until(`document.querySelector('.cc-window-titlebar')`, 'the project list', 100);
    await run(`localStorage.setItem('cc.locale', 'en')`);
    await app.open('/?ui=handheld&again');
    await until(`document.body.innerText.includes('New Project')`, 'the project list in English', 100);
    await hands.choose('New Project');
    await until(`document.querySelector('.hh-timeline')`, 'the editor', 100);

    // ── The choices, all of them on the screen at once ──
    await openDialog();
    await hands.choose('Screen', DIALOG);
    await hands.choose('Camera', DIALOG);
    await until(`document.querySelector('${DIALOG} video')?.videoWidth > 0 && document.querySelector('${DIALOG} select')`, 'the camera');
    assert.deepEqual(await run(`[...document.querySelectorAll('${DIALOG} [aria-pressed=true]')].map((button) => button.textContent)`), ['Screen', 'Camera', 'Microphone']);
    await shoot('1-choices');
    await fits(DIALOG);
    assert.equal(await run(`(({ scrollHeight, clientHeight }) => scrollHeight - clientHeight)(document.querySelector('${DIALOG} .cc-record-choices'))`), 0, 'nothing is hidden below');

    assert.equal(await run(`(() => {
      const [stage, video] = ['.cc-record-stage', '.cc-record-stage video'].map((one) => document.querySelector(one).getBoundingClientRect());
      return Math.abs(stage.height - video.height) < 1;
    })()`), true, 'the whole picture of the camera is there, not only its top');

    // ── Stopped while it counts ──
    await hands.choose('Start recording', DIALOG);
    await until(`document.querySelector('${COUNTDOWN} time')`, 'the countdown');
    await shoot('2-countdown');
    if (input === 'pad') await press('b');
    else await hands.choose('Cancel', COUNTDOWN);
    await until(`!document.querySelector('${COUNTDOWN}')`, 'the end of the countdown', 10);
    await wait(1_200);
    assert.equal(await run(`!document.querySelector('${BAR}')`), true, 'nothing is recorded after that');
    assert.equal((await timeline()).items.length, 0);

    // ── Recorded. The open panel makes room for it, and a controller has its end in reach ──
    await openDialog();
    await hands.choose('Start recording', DIALOG);
    await until(`document.querySelector('${BAR}')?.dataset.phase === 'recording'`, 'the recording');
    await until(`!document.querySelector('.hh-sheet:not([hidden])')`, 'the panel to close');
    await wait(2_000);
    await shoot('3-runs');
    await fits(BAR);
    if (input === 'pad') {
      assert.equal(await run(`document.activeElement.textContent`), 'Done');
      await press('a');
    } else {
      await hands.choose('Pause recording', BAR);
      await until(`document.querySelector('${BAR}').dataset.phase === 'paused'`, 'the pause');
      await hands.choose('Done', BAR);
    }
    for (const end = Date.now() + 60_000; (await timeline()).items.length < 2; await wait(250)) assert.ok(Date.now() < end, 'the clips');
    const { items, linkGroups } = await timeline();
    assert.deepEqual([items.map(({ kind }) => kind), linkGroups?.length], [['video', 'video'], 1]);
    await until(`!document.querySelector('${BAR}') && !document.querySelector('.cc-record-card')`, 'the end of the recording');
    await wait(800);
    await shoot('4-in-the-timeline');
  } catch (error) {
    await shoot('failed').catch(() => undefined);
    throw error;
  } finally {
    await app.close();
  }
}

await tryWith('pad', 1920, 1080);
await tryWith('touch', 1280, 800);
console.log('recording on a handheld ok');
