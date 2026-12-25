// "Connect to a server" on the project list of the real page, once with only a controller and once with only
// fingers. The desktop app is played by the test; server-window.verify.ts tries the real one against real servers.
import assert from 'node:assert/strict';
import { startHandheldApp } from '../handheld/handheldApp.verify-support';
import { padHands, touchHands } from '../handheld/hands.verify-support';
import type { ServerAnswer } from '../../shared/server-connection';

const ORIGIN = 'https://192.168.1.20';
const FINGERPRINT = Array.from({ length: 32 }, (_, index) => (index + 160).toString(16).toUpperCase()).join(':');
const ANSWERS: ServerAnswer[] = [
  { state: 'unreachable' },
  { state: 'unknown-certificate', host: '192.168.1.20', fingerprint: FINGERPRINT, isChanged: false },
  { state: 'opened', origin: ORIGIN },
  { state: 'unknown-certificate', host: '192.168.1.20', fingerprint: FINGERPRINT, isChanged: true },
];
const DESKTOP = `(() => {
  const answers = ${JSON.stringify(ANSWERS)};
  window.asked = [];
  window.openChatCutDesktop = {
    platform: 'linux',
    windowAction: async () => {},
    subscribeUiScale: () => () => {},
    projectStore: async () => ({ version: 1, entries: {} }),
    connectToServer: async (...question) => { asked.push(question.filter(Boolean)); return answers.shift(); },
    giveUpServer: async () => {},
    subscribeLostServer: (listener) => { window.loseServer = listener; return () => {}; },
  };
})()`;

const app = await startHandheldApp({ pad: true });
const { run, until } = app;

async function connect(input: 'pad' | 'touch'): Promise<void> {
  const hands = input === 'pad' ? padHands(app) : touchHands(app);
  const dialog = '[role=dialog]';
  const says = (words: string) => until(`document.querySelector('${dialog}')?.innerText.includes(${JSON.stringify(words)})`, words);
  const gone = () => until(`!document.querySelector('${dialog}')`, 'the dialog to close');
  await (input === 'pad' ? app.resize(1920, 1080) : app.resize(1280, 800));
  await app.open(`/?ui=handheld&${input}`);
  // What comes last moves the buttons.
  await until(`location.search.endsWith('${input}') && document.body.innerText.includes('Configure a model')`, 'the project list', 100);
  // Whoever reads the controller also gives fingers their keyboard, and arrives a little after the list.
  await run('fakePad.polls(1)');
  if (input === 'touch') await run('fakePad.unplug()');

  await hands.choose('Connect to a server');
  // With a controller the keyboard is there at once, because there is no address yet.
  if (input === 'touch') await hands.choose('192.168.1.20', dialog);
  await until(`document.querySelector('.hh-osk')`, 'the on-screen keyboard');
  await hands.type('192.168.1.20');
  await app.shoot(process.env.HH_SHOTS, `connect-address-${input}`);
  assert.equal(await run(`Math.round(document.querySelector('${dialog}').getBoundingClientRect().width / innerWidth * 100)`), 41, 'as large as everything around it');
  assert(await run(`(() => {
    const field = document.querySelector('${dialog} input').getBoundingClientRect();
    return field.bottom <= document.querySelector('.hh-osk').getBoundingClientRect().top;
  })()`), 'the keyboard leaves the address visible');
  await hands.closeKeyboard();
  await hands.choose('Connect', dialog);
  await says('The server does not answer.');
  await app.shoot(process.env.HH_SHOTS, `connect-problem-${input}`);
  await hands.choose('Retry', dialog);
  await says('This device does not know 192.168.1.20 yet.');
  await says(FINGERPRINT);
  assert.equal(await run(`document.activeElement.textContent`), 'Back', 'one more press does not trust it');
  await app.shoot(process.env.HH_SHOTS, `connect-certificate-${input}`);
  await hands.choose('Trust this server', dialog);
  await gone();
  assert.deepEqual(await run('asked'), [['192.168.1.20'], ['192.168.1.20'], ['192.168.1.20', FINGERPRINT]]);

  // The next time the address is there already. Another certificate than before is a reason to stop.
  await hands.choose('Connect to a server');
  assert.equal(await run(`document.querySelector('${dialog} input').value`), ORIGIN);
  await hands.choose('Connect', dialog);
  await says('Warning: 192.168.1.20 shows a different certificate than before.');
  await hands.choose('Back', dialog);
  await gone();
  assert.equal(await run('asked.length'), 4);

  // The window of the server had to close, and this list is on the screen again.
  await run(`loseServer({ origin: '${ORIGIN}', state: 'stopped' })`);
  await says('The window of the server has stopped working.');
  await (input === 'pad' ? hands.back() : hands.choose('Back', dialog));
  await gone();
  console.log(`  ${input}: ok`);
}

try {
  await app.open('/?ui=handheld');
  await until(`document.querySelector('[data-hh-autofocus]')`, 'the project list', 100);
  assert(!await run(`document.body.innerText.includes('连接到服务器')`), 'a browser has no app to come back to');
  await app.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: DESKTOP });
  for (const input of ['pad', 'touch'] as const) {
    await run(`localStorage.clear(); localStorage.setItem('cc.locale', 'en')`);
    await connect(input);
  }
} catch (error) {
  await app.shoot(process.env.HH_SHOTS, 'failed-connect');
  throw error;
} finally {
  await app.close();
}
console.log('serverConnection.browser.verify: ok');
