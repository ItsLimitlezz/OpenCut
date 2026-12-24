// Writes the unsaved changes of one window to its draft, one write after the other and never too often.
import type { Draft, DraftStore } from './drafts';

const DRAFT_AFTER_MS = 250;

export class DraftKeeper {
  private readonly drafts: DraftStore;
  private readonly projectId: string;
  private readonly clientId: string;
  /** The changes as they are now, or null when the server has everything. */
  private readonly current: () => Omit<Draft, 'projectId' | 'clientId' | 'savedAt'> | null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private work: Promise<void> = Promise.resolve();
  private stored: unknown;

  constructor(drafts: DraftStore, projectId: string, clientId: string, current: DraftKeeper['current']) {
    this.drafts = drafts;
    this.projectId = projectId;
    this.clientId = clientId;
    this.current = current;
  }

  /** The current changes, if there are any, are in this browser's storage. */
  get isKept(): boolean {
    const draft = this.current();
    return !draft || draft.doc === this.stored;
  }

  keepSoon(): void {
    this.timer ??= setTimeout(() => { void this.keep(); }, DRAFT_AFTER_MS);
  }

  /** Starts the write before it returns, for the moment a page is left. */
  keep(): Promise<void> {
    this.cancel();
    const draft = this.current();
    if (draft) {
      const { projectId, clientId } = this;
      this.work = this.work.then(() => this.drafts.put({ ...draft, projectId, clientId, savedAt: Date.now() })).then(
        () => { this.stored = draft.doc; },
        (error: unknown) => console.error('[hosted] could not keep unsaved changes in this browser:', error),
      );
    }
    return this.work;
  }

  forget(clientId = this.clientId): Promise<void> {
    if (clientId === this.clientId) this.cancel();
    this.work = this.work.then(() => this.drafts.remove(this.projectId, clientId)).catch(() => undefined);
    return this.work;
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
