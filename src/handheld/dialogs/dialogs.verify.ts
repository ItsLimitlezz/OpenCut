// Without the handheld host the editor must keep the browser's own dialogs, and
// no call site may go back to a dialog a controller cannot reach.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { alertDialog, confirmDialog, pickOption, promptDialog, registerDialogHost, type DialogRequest } from './dialogs';

const native: string[] = [];
Object.assign(globalThis, {
  window: {
    confirm: (text: string) => { native.push(`confirm ${text}`); return true; },
    prompt: (text: string, value: string) => { native.push(`prompt ${text} ${value}`); return 'typed'; },
    alert: (text: string) => { native.push(`alert ${text}`); },
  },
});

const answer = confirmDialog('sure?');
assert.deepEqual(native, ['confirm sure?'], 'desktop: the native dialog opens during the click, not after it');
assert.equal(await answer, true);
assert.equal(await promptDialog('name', 'old'), 'typed');
await alertDialog('oops');
assert.deepEqual(native.splice(0), ['confirm sure?', 'prompt name old', 'alert oops']);

const asked: DialogRequest[] = [];
const unregister = registerDialogHost((request) => asked.push(request));
const inPage = confirmDialog('sure?');
void promptDialog('name', 'old');
void pickOption('list', [{ value: 'a', label: 'A' }], 'a');
assert.deepEqual([asked.map((request) => request.kind), native], [['confirm', 'prompt', 'pick'], []], 'handheld: nothing native opens');
assert.ok(asked[0]!.kind === 'confirm');
asked[0]!.resolve(false);
assert.equal(await inPage, false);
unregister();
await confirmDialog('again');
assert.equal(native.length, 1, 'the native dialogs return with the desktop layout');

const src = fileURLToPath(new URL('../../', import.meta.url));
const direct = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && !file.includes('.verify.') && !/handheld[\\/]dialogs[\\/]dialogs\.ts$/.test(file))
  .filter((file) => /window\.(confirm|prompt|alert)\(/.test(readFileSync(`${src}${file}`, 'utf8')));
assert.deepEqual(direct, [], 'use confirmDialog, promptDialog or alertDialog instead');

console.log('dialogs.verify: native dialogs on the desktop, in-page dialogs on the handheld, and no call site around them');
