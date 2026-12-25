// One browser window of a person, for the tests of ProjectSession: its editor, its connection and its storage.
import { mock } from 'node:test';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import type { ProjectDoc } from '../editor/types';
import type { Draft, DraftStore } from './drafts';
import { OperationError, type CallOperation } from './headlessClient';
import { ProjectSession } from './projectSession';
import { ServerError, type TestServer } from './testServer';

/** Lets every answer arrive that needs no time. */
export const settle = async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); };
/** Lets time pass in small steps, so that every answer arrives before the next timer. */
export async function pass(ms: number): Promise<void> {
  await settle();
  for (let left = ms; left > 0; left -= 250) {
    mock.timers.tick(Math.min(250, left));
    await settle();
  }
}

/** The result of something that itself waits. */
export async function after<T>(ms: number, work: Promise<T>): Promise<T> {
  await pass(ms);
  return work;
}

export const document = (title = 'first'): ProjectDoc => ({
  version: CURRENT_PROJECT_VERSION, assets: [], mediaFolders: [], activeTimelineId: 'tl_1',
  timelines: ['tl_1', 'tl_2'].map((id, order) => ({
    id, name: id === 'tl_1' ? title : 'Second', order, fps: 30, width: 1920, height: 1080, items: [], selectedId: null,
  })),
} as ProjectDoc);
export const titled = (doc: ProjectDoc, name: string): ProjectDoc => ({
  ...doc, timelines: doc.timelines.map((timeline, index) => (index ? timeline : { ...timeline, name })),
});
export const titleOf = (doc: ProjectDoc): string => doc.timelines[0]!.name;

export function memoryDrafts() {
  const drafts = new Map<string, Draft>();
  const store: DraftStore = {
    find: async (projectId) => [...drafts.values()].find((draft) => draft.projectId === projectId) ?? null,
    put: async (draft) => { drafts.set(`${draft.projectId} ${draft.clientId}`, draft); },
    remove: async (projectId, clientId) => { drafts.delete(`${projectId} ${clientId}`); },
  };
  return { drafts, store };
}

interface Line {
  isDown: boolean;
  isLoggedOut: boolean;
  /** The server does what this call asks for, but its answer never arrives. */
  losesAnswerOf?: string;
  refuses?: { name: string; code: string };
}

/** One browser window of a person, whose editor shows `shown`. */
export class BrowserWindow {
  readonly line: Line = { isDown: false, isLoggedOut: false };
  readonly calls: string[] = [];
  readonly session: ProjectSession;
  shown!: ProjectDoc;
  readonly storage: ReturnType<typeof memoryDrafts>;

  constructor(server: TestServer, user: string, projectId: string, clientId: string, storage = memoryDrafts()) {
    this.storage = storage;
    const { line, calls } = this;
    const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      calls.push(name);
      await Promise.resolve();
      if (line.isDown) throw new OperationError('offline', 'no connection');
      if (line.isLoggedOut) throw new OperationError('unauthenticated', 'Log in again.');
      if (line.refuses?.name === name) throw new OperationError(line.refuses.code, 'This cannot be stored.');
      const result = await server.run(user, name, args, signal).catch((error: unknown) => {
        throw error instanceof ServerError ? new OperationError(error.code, error.message, error.details) : error;
      });
      if (line.losesAnswerOf === name) {
        line.losesAnswerOf = undefined;
        throw new OperationError('offline', 'the answer got lost');
      }
      return result;
    };
    this.session = new ProjectSession({
      projectId, clientId, call: call as CallOperation, drafts: storage.store, readDocument: (stored) => stored as ProjectDoc,
    });
    this.session.onDocument((doc) => { this.shown = doc; });
  }

  async open(): Promise<this> {
    this.shown = (await this.session.open()).doc;
    await settle();
    return this;
  }

  /** The editor asks first whether it may change anything. */
  edit(title: string): void {
    if (!this.session.getState().canEdit) return;
    this.shown = titled(this.shown, title);
    this.session.update(this.shown);
  }

  get notice() { return this.session.getState().notice?.kind; }
  get conflict() { return this.session.getState().conflict?.cause; }
  count(name: string): number { return this.calls.filter((call) => call === name).length; }
}
