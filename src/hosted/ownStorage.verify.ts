// Two people and an older local editor share one browser, and none of them sees another.
import assert from 'node:assert/strict';
import { ownDatabases, ownStorage, userPrefix } from './ownStorage';

/** The storage of a browser, without the browser. */
function memoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => { entries.set(name, value); },
    removeItem: (name) => { entries.delete(name); },
    clear: () => entries.clear(),
  };
}

const browser = memoryStorage();
browser.setItem('skin', 'local');
const [ada, bob] = ['ada', 'bob'].map((id) => ownStorage(browser, userPrefix(id)));
assert.equal(ada!.getItem('skin'), null);
ada!.setItem('skin', 'dark');
ada!.setItem('cc.zoom', '2');
bob!.setItem('skin', 'light');
assert.deepEqual([ada!.length, ada!.key(1), bob!.length, bob!.getItem('skin')], [2, 'cc.zoom', 1, 'light']);
ada!.clear();
assert.deepEqual([ada!.length, bob!.getItem('skin'), browser.getItem('skin')], [0, 'light', 'local']);
const opened: string[] = [];
const factory = {
  open: (name: string) => { opened.push(name); },
  databases: async () => [{ name: 'openchatcut' }, { name: `${userPrefix('bob')}openchatcut` }, { name: `${userPrefix('ada')}kv` }],
} as unknown as IDBFactory;
ownDatabases(factory, userPrefix('ada')).open('openchatcut', 1);
assert.deepEqual(opened, [`${userPrefix('ada')}openchatcut`]);
assert.deepEqual(await ownDatabases(factory, userPrefix('ada')).databases(), [{ name: 'kv' }]);
console.log('ownStorage.verify: ok');
