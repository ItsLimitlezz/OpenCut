// Preloaded by restore.verify: kills the process before one of the steps with which a restore changes the library.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { rename, rm } = fs.promises;
let steps = 0;
const step = () => {
  // They begin when the plan is on disk.
  if (!fs.existsSync(process.env.TEST_JOURNAL)) return;
  if (steps === Number(process.env.TEST_KILL_AT)) process.kill(process.pid, 'SIGKILL');
  steps += 1;
};
fs.promises.rename = (...args) => { step(); return rename(...args); };
fs.promises.rm = (...args) => { step(); return rm(...args); };
syncBuiltinESMExports();
