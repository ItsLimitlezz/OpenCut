// What belongs to a project or a person but is not the document, such as chats and jobs, read from and
// written to the server only. The local editor's copy in the browser, with its merge at the next start, is
// what must not happen here: the browser may belong to several people, and hold an older library.
import type { SharedKvBackend } from '../persist/sharedKvLocal';
import { requestEntry, requestMutation } from '../persist/sharedKvRequests';
import { requestOwnKeys, requestProjectStore } from '../persist/projectStoreTransport';

/** Lists that other windows add to as well: the server applies only what changed since this window knew them. */
const LISTS = /^(?:jobs|review):/;
const known = new Map<string, unknown>();

export const hostedKv: SharedKvBackend = {
  get: async <T>(key: string) => {
    const { found, value } = await requestEntry(key);
    if (LISTS.test(key)) known.set(key, value);
    return found ? value as T : undefined;
  },
  set: async (key, value) => {
    await requestProjectStore({ operation: 'set', key, value, base: known.get(key) });
    if (LISTS.test(key)) known.set(key, value);
  },
  delete: async (key) => { await requestProjectStore({ operation: 'delete', key }); },
  // Of the person only, such as their products. What belongs to a project is not in the list.
  keys: requestOwnKeys,
  writeAgentRuntime: requestMutation,
  updateAgentRunLease: requestMutation,
};
