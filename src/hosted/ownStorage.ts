// Gives everybody who logs in to a server their own browser storage. All people of a browser share one origin,
// and it may also hold projects of an earlier local editor. Instead of trusting every store to add the user to
// its name, the page gets a localStorage, sessionStorage and indexedDB that do. main.tsx imports this first,
// before any module reads a setting.
import { hostedPage } from './hostedMode';

/** Outside the storage of any user: who used this browser last. Other windows notice a change. */
const LAST_USER = 'openchatcut-hosted-user';
const RETURN_TO = 'openchatcut-return-to';

export const userPrefix = (userId: string): string => `openchatcut-user:${userId}:`;

/** The entries of `storage` whose names start with `prefix`, shown without it. */
export function ownStorage(storage: Storage, prefix: string): Storage {
  const names = () => Array.from({ length: storage.length }, (_, index) => storage.key(index)!)
    .filter((name) => name.startsWith(prefix));
  return {
    get length() { return names().length; },
    key: (index) => names()[index]?.slice(prefix.length) ?? null,
    getItem: (name) => storage.getItem(prefix + name),
    setItem: (name, value) => storage.setItem(prefix + name, value),
    removeItem: (name) => storage.removeItem(prefix + name),
    clear: () => { for (const name of names()) storage.removeItem(name); },
  };
}

/** The databases whose names start with `prefix`. */
export function ownDatabases(factory: IDBFactory, prefix: string): IDBFactory {
  return {
    open: (name, version) => factory.open(prefix + name, version),
    deleteDatabase: (name) => factory.deleteDatabase(prefix + name),
    cmp: (first, second) => factory.cmp(first, second),
    databases: async () => (await factory.databases())
      .filter(({ name }) => name?.startsWith(prefix))
      .map((info) => ({ ...info, name: info.name!.slice(prefix.length) })),
  };
}

/** For the login page, which leads back to the start of the editor and not to the project. */
export function rememberPlace(): void {
  sessionStorage.setItem(RETURN_TO, window.location.search + window.location.hash);
}

function returnToPlace(): void {
  const place = sessionStorage.getItem(RETURN_TO);
  sessionStorage.removeItem(RETURN_TO);
  if (place && !window.location.hash) window.history.replaceState(null, '', place);
}

let shared: Storage | undefined;

/** Calls back when somebody else opens the editor in another window of this browser. */
export function onOtherUser(userId: string, callback: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (event.storageArea === shared && event.key === LAST_USER && event.newValue && event.newValue !== userId) callback();
  };
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

function installOwnStorage(userId: string): void {
  const prefix = userPrefix(userId);
  shared = window.localStorage;
  const own = {
    localStorage: ownStorage(window.localStorage, prefix),
    sessionStorage: ownStorage(window.sessionStorage, prefix),
    indexedDB: ownDatabases(window.indexedDB, prefix),
  };
  for (const [name, value] of Object.entries(own)) {
    Object.defineProperty(window, name, { configurable: true, value });
  }
  shared.setItem(LAST_USER, userId);
  returnToPlace();
}

const page = hostedPage();
if (page) installOwnStorage(page.user.id);
