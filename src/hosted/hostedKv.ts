// What belongs to a project or a person but is not the document, such as chats and jobs, read from and
// written to the server only. The local editor's copy in the browser, with its merge at the next start, is
// what must not happen here: the browser may belong to several people, and hold an older library.
import type { SharedKvBackend } from '../persist/sharedKvLocal';
import { requestEntry, requestMutation } from '../persist/sharedKvRequests';
import { requestProjectStore } from '../persist/projectStoreTransport';

export const hostedKv: SharedKvBackend = {
  get: async <T>(key: string) => {
    const { found, value } = await requestEntry(key);
    return found ? value as T : undefined;
  },
  set: async (key, value) => { await requestProjectStore({ operation: 'set', key, value }); },
  delete: async (key) => { await requestProjectStore({ operation: 'delete', key }); },
  // The server lists no keys. Only the clean-up of old agent results asks, and it leaves them then.
  keys: async () => [],
  writeAgentRuntime: requestMutation,
  updateAgentRunLease: requestMutation,
};
