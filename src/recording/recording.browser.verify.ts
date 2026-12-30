// Recording in the real editor in headless Chrome, with a camera, a microphone and a screen that Chrome makes up:
// from the button to the clips in the timeline.
import assert from 'node:assert/strict';
import { trackAlias, type TimelineState } from '../editor/types';
import { startHandheldApp, wait } from '../handheld/handheldApp.verify-support';
import { touchHands } from '../handheld/hands.verify-support';

const app = await startHandheldApp({
  browserFlags: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    // The page records itself.
    '--auto-select-tab-capture-source-by-title=CTD Edit Studio',
  ],
});
const { run, until } = app;
const hands = touchHands(app);
const DIALOG = '.cc-record-dialog';
const BAR = '.cc-record-bar';
const CARD = '.cc-record-card';
const shoot = (name: string) => app.shoot(process.env.SHOTS, name);
const pressed = () => run<string[]>(`[...document.querySelectorAll('${DIALOG} [aria-pressed=true]')].map((button) => button.textContent)`);

/** The timeline of the project, as it is stored. */
const timeline = () => run<TimelineState>(`import('/src/persist/projectStore.ts').then(async ({ loadProject }) => {
  const doc = await loadProject(decodeURIComponent(location.hash.split('/')[2].split('?')[0]));
  return doc.timelines.find(({ id }) => id === doc.activeTimelineId);
})`);
/** Waits until the project has this many clips, and gives them in the order they came. */
async function clips(count: number) {
  for (const end = Date.now() + 60_000; ; await wait(250)) {
    const { items } = await timeline();
    if (items.length === count) return items;
    assert.ok(Date.now() < end, `the project has ${items.length} clips instead of ${count}: ${await run(`document.querySelector('${CARD}')?.innerText`)}`);
  }
}

/** How many seconds of recordings the browser keeps for later. */
const kept = () => run<number>(`new Promise((resolve) => { indexedDB.open('openchatcut-recordings').onsuccess = ({ target }) => {
  target.result.transaction('chunks').objectStore('chunks').count().onsuccess = ({ target: { result } }) => resolve(result);
}; })`);
const isEmpty = async () => {
  for (const end = Date.now() + 15_000; await kept(); await wait(200)) assert.ok(Date.now() < end, 'the browser keeps what the project has');
};

async function openDialog(...sources: string[]): Promise<void> {
  await hands.choose('Record the screen, camera or voice', '.cc-timeline-toolbar');
  await until(`document.querySelector('${DIALOG}')`, 'the dialog');
  for (const name of ['Screen', 'Camera', 'Microphone']) {
    if (sources.includes(name) !== (await pressed()).includes(name)) await hands.choose(name, `${DIALOG} .cc-record-sources`);
  }
  assert.deepEqual(await pressed(), sources);
}
const start = () => hands.choose('Start recording', DIALOG);
const SECONDS = `(([minutes, seconds]) => minutes * 60 + +seconds)(document.querySelector('${BAR} time').textContent.split(':'))`;
const seconds = () => run<number>(SECONDS);
const runsFor = (atLeast: number) => until(`document.querySelector('${BAR} time') && ${SECONDS} >= ${atLeast}`, `${atLeast} seconds of recording`);

/** Whether a stored file has a picture and a sound, and how long it is. */
const look = (src: string) => run<{ duration: number; width: number; peak: number }>(`(async () => {
  const video = document.createElement('video');
  video.src = ${JSON.stringify(src)};
  await new Promise((resolve, reject) => { video.onloadedmetadata = resolve; video.onerror = () => reject(new Error('unreadable: ' + video.src)); });
  const sound = await new AudioContext().decodeAudioData(await (await fetch(video.src)).arrayBuffer()).catch(() => null);
  return { duration: video.duration, width: video.videoWidth, peak: sound ? Math.max(...Array.from(sound.getChannelData(0).filter((_, at) => at % 7 === 0), Math.abs)) : 0 };
})()`);

/**
 * Makes the screen and the camera show the same clock: stripes that count twentieths of a second. It stands still when
 * `clockStops`. In this code one stripe changes at a time, so a picture that is still half the last one is off by one.
 */
const SAME_CLOCK = `(() => {
  const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), pen = canvas.getContext('2d');
  setInterval(() => {
    if (window.clockStops) return;
    const count = Math.floor(performance.now() / 50) % 4096, now = count ^ count >> 1;
    for (let bit = 0; bit < 12; bit += 1) { pen.fillStyle = now >> bit & 1 ? '#fff' : '#000'; pen.fillRect(bit * 53, 0, 53, 360); }
  }, 10);
  const { mediaDevices } = navigator, ask = mediaDevices.getUserMedia.bind(mediaDevices);
  window.realDevices = { getUserMedia: ask, getDisplayMedia: mediaDevices.getDisplayMedia.bind(mediaDevices) };
  mediaDevices.getDisplayMedia = async () => canvas.captureStream(30);
  mediaDevices.getUserMedia = async (options) => (options.video ? canvas.captureStream(30) : ask(options));
})()`;
/** What that clock shows in the file at this second. */
const clockAt = (src: string, second: number) => run<number>(`(async () => {
  const video = Object.assign(document.createElement('video'), { src: ${JSON.stringify(src)}, muted: true });
  await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = reject; });
  await new Promise((resolve) => { video.onseeked = resolve; video.currentTime = ${second}; });
  const pen = new OffscreenCanvas(640, 360).getContext('2d');
  // On a busy computer the picture comes a little after the news that it is there. Until then nothing is drawn.
  for (let tries = 0; tries < 100 && !pen.getImageData(0, 0, 1, 1).data[3]; tries += 1) {
    if (tries) await new Promise((resolve) => setTimeout(resolve, 50));
    pen.drawImage(video, 0, 0, 640, 360);
  }
  let count = 0;
  for (let bit = 11; bit >= 0; bit -= 1) count = count * 2 + (count % 2 ^ (pen.getImageData(bit * 53 + 26, 180, 1, 1).data[1] > 127));
  return count;
})()`);

try {
  await app.resize(1440, 900);
  await app.open('/?ui=desktop');
  await until(`document.querySelector('.cc-window-titlebar')`, 'the project list', 100);
  await run(`localStorage.setItem('cc.locale', 'en')`);
  await app.open('/?ui=desktop&again');
  await until(`document.body.innerText.includes('New Project')`, 'the project list in English', 100);
  await hands.choose('New Project');
  await until(`document.querySelector('.cc-timeline-toolbar')`, 'the editor', 100);

  // ── The voice alone, with the countdown ──
  await openDialog('Microphone');
  await until(`document.querySelector('${DIALOG} .cc-record-level').style.getPropertyValue('--level') > 0.3`, 'the level of the microphone');
  await shoot('1-voice');
  await start();
  await until(`document.querySelector('.cc-record-countdown time')?.textContent === '3'`, 'the countdown');
  await shoot('2-countdown');
  await runsFor(2);
  await shoot('3-voice-runs');
  await hands.choose('Done', BAR);
  const [voice] = await clips(1);
  assert.deepEqual([voice!.kind, trackAlias(await timeline(), voice!.track), voice!.startFrame], ['audio', 'A1', 0]);
  assert.ok(voice!.durationInFrames >= 55 && voice!.durationInFrames < 600, `the length of the voice: ${voice!.durationInFrames}`);
  assert.match(voice!.name, /^Voiceover \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.weba$/);
  const heard = await look(voice!.src!);
  assert.ok(heard.peak > 0.05 && Number.isFinite(heard.duration), `the voice can be heard: ${JSON.stringify(heard)}`);
  await isEmpty();

  // ── The screen, the camera and the voice, with a pause ──
  await openDialog('Screen', 'Camera', 'Microphone');
  await until(`document.querySelector('${DIALOG} video')?.videoWidth > 0`, 'the camera');
  await run(`(() => { const box = [...document.querySelectorAll('${DIALOG} label')].find((label) => label.innerText.includes('Count down')).querySelector('input'); if (box.checked) box.click(); })()`);
  await shoot('4-everything');
  await start();
  await until(`document.querySelector('${BAR}')?.dataset.phase === 'recording'`, 'the recording');
  const began = Date.now();
  await runsFor(2);
  await hands.choose('Pause recording', BAR);
  await until(`document.querySelector('${BAR}').dataset.phase === 'paused'`, 'the pause');
  await wait(300);
  const paused = await seconds();
  await wait(2_000);
  assert.equal(await seconds(), paused, 'the time stands still in a pause');
  await shoot('5-paused');
  await hands.choose('Resume recording', BAR);
  await wait(1_500);
  const shown = await seconds();
  await hands.choose('Done', BAR);
  const wall = (Date.now() - began) / 1000;
  const [, screen, camera] = await clips(3);
  const now = await timeline();
  assert.deepEqual([screen, camera].map((item) => [item!.kind, trackAlias(now, item!.track)]), [['video', 'V1'], ['video', 'V2']]);
  assert.deepEqual([screen!.startFrame, screen!.durationInFrames], [camera!.startFrame, camera!.durationInFrames], 'they show the same moments');
  const length = screen!.durationInFrames / 30;
  assert.ok(length > shown - 0.3 && length < wall - 2, `the length without the pause: ${length} s, with ${shown} s shown and ${wall} s passed`);
  assert.ok(camera!.transform!.scale! < 0.4);
  assert.deepEqual(now.linkGroups!.map(({ itemIds }) => itemIds), [[screen!.id, camera!.id]]);
  const [screenFile, cameraFile] = [await look(screen!.src!), await look(camera!.src!)];
  assert.ok(screenFile.width > 0 && screenFile.peak === 0, `the screen has a picture and no sound: ${JSON.stringify(screenFile)}`);
  assert.ok(cameraFile.width > 0 && cameraFile.peak > 0.05, `the camera has the voice: ${JSON.stringify(cameraFile)}`);
  await wait(800);
  await shoot('6-in-the-timeline');

  await hands.choose('Undo');
  await clips(1);

  // ── The screen and the camera show the same moment. At the end nothing moves, and that belongs to it too ──
  await run(SAME_CLOCK);
  await openDialog('Screen', 'Camera', 'Microphone');
  await start();
  await runsFor(3);
  await run(`window.clockStops = true`);
  await runsFor(6);
  await hands.choose('Done', BAR);
  const [, one, other] = await clips(3);
  assert.equal(one!.durationInFrames, other!.durationInFrames);
  assert.ok(one!.durationInFrames >= 5.7 * 30, `the still end is in the project: ${one!.durationInFrames / 30} s`);
  for (const second of [0.5, 1, 2, one!.durationInFrames / 30 - 0.3]) {
    const [left, right] = [await clockAt(one!.src!, (one!.srcInFrame ?? 0) / 30 + second), await clockAt(other!.src!, (other!.srcInFrame ?? 0) / 30 + second)];
    assert.ok(Math.abs(left - right) <= 4, `at ${second} s the screen and the camera are ${(left - right) * 50} ms apart`);
  }
  await run(`Object.assign(navigator.mediaDevices, realDevices)`);
  await hands.choose('Undo');
  await clips(1);

  // ── Discarded without a trace ──
  await openDialog('Screen');
  await start();
  await runsFor(1);
  await hands.choose('Discard recording', BAR);
  await until(`!document.querySelector('${BAR}') && !document.querySelector('${CARD}')`, 'the end of the recording');
  await clips(1);

  // ── The person ends the sharing in the browser ──
  await openDialog('Screen');
  await run(`(() => {
    const ask = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (options) => (window.shared = await ask(options));
  })()`);
  await start();
  await runsFor(2);
  await run(`(() => { const [track] = shared.getVideoTracks(); track.stop(); track.dispatchEvent(new Event('ended')); })()`);
  assert.equal((await clips(2))[1]!.kind, 'video', 'everything until then is in the project');

  // ── The window closes while it records. The recording is offered afterwards ──
  await openDialog('Microphone');
  await start();
  await runsFor(3);
  const address = await run<string>(`location.hash`);
  await app.open(`/?ui=desktop&later${address}`);
  await until(`document.querySelector('${CARD}')?.innerText.includes('was not added to a project yet')`, 'the offer', 100);
  await shoot('7-left-behind');
  await hands.choose('Add to the project', CARD);
  const saved = (await clips(3))[2]!;
  assert.equal(saved.kind, 'audio');
  assert.ok(saved.durationInFrames >= 45, `at least the parts that were written: ${saved.durationInFrames}`);
  await until(`!document.querySelector('${CARD}')`, 'the end of the offer');

  await isEmpty();

  // ── The person goes back to the project list while the recording is on its way ──
  await openDialog('Microphone');
  await start();
  await runsFor(3);
  await run(`(() => {
    const { prototype } = XMLHttpRequest, { send } = prototype, waiting = [];
    prototype.send = function (...content) { waiting.push(() => send.apply(this, content)); };
    window.letUploadsGo = () => { prototype.send = send; for (const go of waiting) go(); };
  })()`);
  await hands.choose('Done', BAR);
  await until(`document.querySelector('${CARD} progress')`, 'the upload');
  await hands.choose('Back to projects');
  await until(`document.body.innerText.includes('New Project')`, 'the project list', 100);
  assert.ok(await kept(), 'the recording is still in the browser');
  await run(`location.hash = ${JSON.stringify(address)}`);
  await until(`document.querySelector('.cc-timeline-toolbar')`, 'the editor', 100);
  await run(`letUploadsGo()`);
  await until(`document.querySelector('${CARD}')?.innerText.includes('was not added to a project yet')`, 'the offer of what was left behind', 100);
  await clips(3);
  await hands.choose('Add to the project', CARD);
  assert.equal((await clips(4))[3]!.kind, 'audio');
  await until(`!document.querySelector('${CARD}')`, 'the end of the offer');
  await isEmpty();

  // ── No permission ──
  await run(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); }`);
  await openDialog('Microphone');
  await until(`document.querySelector('${DIALOG} [role=alert]')?.textContent.startsWith('The microphone is not allowed.')`, 'the reason');
  assert.equal(await run(`document.querySelector('${DIALOG} .cc-record-start').disabled`), true);
  await shoot('8-not-allowed');
  await hands.choose('Cancel', DIALOG);
  await until(`!document.querySelector('${DIALOG}')`, 'the end of the dialog');
  console.log('recording ok');
} catch (error) {
  await shoot('failed').catch(() => undefined);
  throw error;
} finally {
  await app.close();
}
