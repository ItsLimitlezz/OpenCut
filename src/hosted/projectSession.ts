// One open project of a server: loads it, saves changes in order, follows what others do and says what the
// person can do when something is in the way. It never overwrites and never copies a project by itself.
// The React side is useHostedProjectSession.ts; this file knows no page, so that it can be tested alone.
import { revisionOf } from '../agent/external-edit-session';
import type { ProjectDoc } from '../editor/types';
import type { EditorView, OpenProjectResult, WriterInfo } from '../../shared/hosted-editor';
import { keepSelection, onlySelectionChanged } from './documentChanges';
import { DocumentFeed } from './documentFeed';
import { DraftKeeper } from './draftKeeper';
import type { Draft } from './drafts';
import { Follower, type ProjectNews } from './follower';
import { OperationError } from './headlessClient';
import { Naps } from './naps';
import { codeOf, isTemporary, LONGEST_RETRY_MS, messageOf, retryAfter } from './retry';
import {
  stateOf, type Conflict, type OpenedProject, type ProjectSessionOptions, type SessionFacts, type SessionState,
} from './sessionState';
import { ViewReporter } from './viewReporter';
import { WriterSeat } from './writerSeat';

const SAVE_AFTER_MS = 500;
const RENEW_EVERY_MS = 30_000;

export class ProjectSession {
  readonly projectId: string;
  /** Where the person is in a timeline. The page sets it, because only the player knows. */
  readView: (timelineId: string) => Omit<EditorView, 'timelineId'> | null = () => null;

  private readonly options: ProjectSessionOptions;
  private readonly closed = new AbortController();
  private readonly listeners = new Set<() => void>();
  private readonly feed = new DocumentFeed();
  private state: SessionState = { canEdit: false, isViewer: false, notice: null, conflict: null };

  private doc!: ProjectDoc;
  private name = '';
  private role: 'owner' | 'editor' | 'viewer' = 'viewer';
  /** What the server had when `doc` was read or last saved. Changes of others do not move it while ours wait. */
  private revision = '';
  /** `doc` has changes that the server has not confirmed. */
  private unsaved = false;
  /** Saves since `revision` without an answer. The server may have received any of them. */
  private sent: { readonly doc?: ProjectDoc; readonly revision: string }[] = [];
  /** Somebody else, or another window of this person. */
  private writer: WriterInfo | null = null;
  /** The window that closed before the changes that this one goes on with were saved. */
  private predecessor: string | undefined;
  /** It still has the lease, which this window may take without asking. */
  private isSuccessor = false;

  private access: SessionFacts['access'] = 'ok';
  private conflict: Conflict | null = null;
  private conflictHidden = false;
  private refusal: string | undefined;
  private saveFailures = 0;
  private saving: Promise<void> | undefined;
  /** Ends the calls of a save that will never be answered, because the connection is dead. */
  private sending = new AbortController();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private renewTimer: ReturnType<typeof setInterval> | undefined;
  private readonly draft: DraftKeeper;
  private readonly view: ViewReporter;
  private readonly naps = new Naps();
  private readonly seat: WriterSeat;
  private readonly follower: Follower;

  constructor(options: ProjectSessionOptions) {
    this.options = options;
    const { projectId, clientId, call, drafts } = options;
    this.projectId = projectId;
    this.seat = new WriterSeat(call, projectId, clientId, this.closed.signal);
    this.follower = new Follower({
      call,
      projectId,
      closed: this.closed.signal,
      onNews: (news) => this.observe(news),
      onFailure: (error) => { if (!this.lostAccess(codeOf(error))) this.publish(); },
    });
    this.draft = new DraftKeeper(drafts, projectId, clientId, () => (this.unsaved ? {
      doc: this.doc, name: this.name, baseRevision: this.revision, sentRevisions: this.sent.map(({ revision }) => revision),
    } : null));
    this.view = new ViewReporter(call, projectId, () => {
      const timelineId = this.doc.activeTimelineId;
      const view = this.readView(timelineId);
      return view && this.access === 'ok' ? { timelineId, ...view } : null;
    });
  }

  // ── what the page reads ───────────────────────────────────────────────────

  getState = (): SessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Calls back with documents that came from the server while the project was open. */
  onDocument(listener: (doc: ProjectDoc) => void): () => void { return this.feed.listen(listener); }

  get hasUnsavedChanges(): boolean { return this.unsaved; }
  get isOwner(): boolean { return this.role === 'owner'; }

  /** The unsaved changes, if there are any, are in this browser's storage. */
  get isKept(): boolean { return this.draft.isKept; }

  private publish(): void {
    const next = stateOf({
      access: this.access, isViewer: this.role === 'viewer', writer: this.writer, unsaved: this.unsaved,
      conflict: this.conflict, conflictHidden: this.conflictHidden, refusal: this.refusal,
      isOffline: (this.saveFailures > 1 && this.refusal === undefined) || this.follower.failures > 1,
    });
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  // ── opening ───────────────────────────────────────────────────────────────

  /** Rejects with an OperationError when the project cannot be opened and has no unsaved changes here. */
  async open(): Promise<OpenedProject> {
    const { drafts, clientId } = this.options;
    const draft = await drafts.find(this.projectId, clientId).catch(() => null);
    const project = await (draft ? this.readIfAllowed() : this.read());
    if (project) this.accept(project);
    if (draft) await this.resume(draft, project?.revision);
    if (!project && !this.unsaved) throw new OperationError('not_found', 'You no longer have access to this project.');
    const view = project?.view ?? null;
    if (view && this.doc.timelines.some(({ id }) => id === view.timelineId)) {
      this.doc = { ...this.doc, activeTimelineId: view.timelineId };
    }
    this.renewTimer = setInterval(() => this.renew(), RENEW_EVERY_MS);
    this.publish();
    void this.follower.run(this.revision);
    if (this.unsaved) this.saveSoon();
    return { doc: this.doc, name: this.name, view };
  }

  private read(): Promise<OpenProjectResult> {
    return this.options.call('open_project', { projectId: this.projectId }, this.closed.signal);
  }

  /** Null when the person has no access to the project any more. */
  private readIfAllowed(): Promise<OpenProjectResult | null> {
    return this.read().catch((error: unknown) => {
      if (this.lostAccess(codeOf(error)) && this.access === 'no-access') return null;
      throw error;
    });
  }

  private accept({ doc, revision, name, role, writer }: OpenProjectResult): void {
    const read = this.options.readDocument(doc);
    if (!read) {
      throw new OperationError('unreadable', 'This project was made by a newer version. Update the server, then open it again.');
    }
    this.doc = read;
    this.name = name;
    this.role = role;
    this.revision = revision;
    this.setWriter(writer);
  }

  /** Goes on with changes from before a crash, a restart or a closed window. */
  private async resume(draft: Draft, serverRevision: string | undefined): Promise<void> {
    const doc = this.options.readDocument(draft.doc);
    if (!doc) return; // Left alone: a newer page can read it.
    if (revisionOf(doc) !== serverRevision) {
      this.doc = doc;
      this.unsaved = true;
      this.predecessor = draft.clientId;
      this.sent = draft.sentRevisions.map((revision) => ({ revision })); // One may still be on its way.
      this.setWriter(this.writer);
      if (serverRevision === undefined) {
        this.name = draft.name;
        this.revision = draft.baseRevision;
        this.setConflict({ cause: 'access' });
      } else if (![draft.baseRevision, ...draft.sentRevisions].includes(serverRevision)) {
        this.revision = draft.baseRevision;
        this.setConflict({ cause: 'changed' });
      } else if (this.role === 'viewer') this.setConflict({ cause: 'access' });
      else if (this.writer) this.setConflict({ cause: 'writer', writer: this.writer });
      await this.draft.keep();
      if (!this.isKept || draft.clientId === this.options.clientId) return;
    }
    await this.draft.forget(draft.clientId);
  }

  // ── changes ───────────────────────────────────────────────────────────────

  /**
   * The document of the editor, after every change. It asks canEdit first, but a change may have begun in the
   * moment before the answer turned: then saving finds out what is in the way.
   */
  update(doc: ProjectDoc): void {
    if (doc === this.doc || this.feed.isReplaced(doc)) return;
    const previous = this.doc;
    if (previous.activeTimelineId !== doc.activeTimelineId) this.view.changed();
    // Clicking around must not take the project from others, nor make their revision old.
    if (!this.unsaved && onlySelectionChanged(previous, doc)) {
      this.doc = doc;
      return;
    }
    if (this.role === 'viewer' && !this.unsaved) return;
    this.doc = doc;
    this.unsaved = true;
    this.seat.used();
    if (!this.saving) this.refusal = undefined;
    this.draft.keepSoon();
    this.saveSoon();
    this.publish();
  }

  /**
   * Saves a document that the editor does not show yet, for an agent's edit. False when the server does not
   * have it in the end: then the editor's own document counts again.
   */
  async commit(doc: ProjectDoc): Promise<boolean> {
    if (!this.state.canEdit) return false;
    const previous = this.doc;
    this.update(doc);
    if (await this.flush(LONGEST_RETRY_MS)) return true;
    if (this.doc === doc) this.update(previous);
    return false;
  }

  /** Saves now. False when changes are still unsaved after `timeoutMs`, or a person must decide first. */
  async flush(timeoutMs: number): Promise<boolean> {
    clearTimeout(this.saveTimer);
    this.naps.wakeAll();
    const end = Date.now() + timeoutMs;
    while (this.unsaved && this.state.canEdit && this.refusal === undefined
      && !this.closed.signal.aborted && Date.now() < end) {
      this.save();
      await Promise.race([this.saving, this.naps.sleep(end - Date.now())]);
    }
    return !this.unsaved;
  }

  // ── saving ────────────────────────────────────────────────────────────────

  private saveSoon(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), SAVE_AFTER_MS);
  }

  private save(): void {
    this.saving ??= this.saveAll().finally(() => {
      this.saving = undefined;
      if (this.closed.signal.aborted && !this.unsaved) void this.seat.release();
      this.publish();
    });
  }

  private async saveAll(): Promise<void> {
    while (this.unsaved && !this.conflict && this.access === 'ok' && !this.closed.signal.aborted) {
      try {
        await this.saveOnce();
        this.publish();
        if (this.unsaved) await this.naps.sleep(SAVE_AFTER_MS); // The person goes on changing things.
      } catch (error) {
        if (this.closed.signal.aborted || !await this.recover(error)) return;
      }
    }
  }

  private async saveOnce(): Promise<void> {
    const { call, clientId, projectId } = this.options;
    const { signal } = this.sending = new AbortController();
    const { epoch } = await this.seat.take(this.revision, this.isSuccessor, signal);
    this.predecessor = undefined;
    this.isSuccessor = false;
    this.writer = null;
    const { doc } = this;
    const sent = { doc, revision: revisionOf(doc) };
    // Unless the server may have a later save, which an undo has to take back.
    if (sent.revision === this.revision && !this.sent.length) return this.saved(doc, this.revision);
    this.sent = [...this.sent.filter(({ revision }) => revision !== sent.revision), sent];
    // First, so that a page that dies now still recognises its own save.
    await this.draft.keep();
    const { revision } = await call('save_project', {
      projectId, clientId, epoch, expectedRevision: this.revision, doc,
    }, signal); // Not cancelled when the project closes: the server gets it or not, but never half.
    this.saved(doc, revision);
  }

  private saved(doc: ProjectDoc | undefined, revision: string): void {
    this.revision = revision;
    this.sent = [];
    this.saveFailures = 0;
    this.refusal = undefined;
    if (doc) this.options.onSaved?.(doc);
    if (this.doc === doc) {
      this.unsaved = false;
      void this.draft.forget();
    } else {
      void this.draft.keep();
    }
  }

  /** True when the server's revision is a save of ours whose answer got lost. */
  private isOwnSave(revision: unknown): boolean {
    const save = this.sent.find((sent) => sent.revision === revision);
    if (save) this.saved(save.doc, save.revision);
    return save !== undefined;
  }

  /** What a failed call means. True to go on saving. */
  private async recover(error: unknown): Promise<boolean> {
    const code = codeOf(error);
    const { details = {} } = error instanceof OperationError ? error : {};
    if (code === 'stale_revision') {
      if (this.isOwnSave(details.currentRevision)) return true;
      this.setConflict({ cause: 'changed' });
      return false;
    }
    if (code === 'writer_lost') {
      this.seat.lose();
      return this.pauseSaving();
    }
    if (code === 'writer_active') {
      const writer = (details.writer ?? { name: '', isYou: false }) as WriterInfo;
      this.setWriter(writer);
      this.setConflict({ cause: 'writer', writer });
      return false;
    }
    // The person can tell somebody about a full disk, so it must not look like a lost connection.
    if (isTemporary(code)) return this.pauseSaving(code === 'storage_full' ? messageOf(error) : undefined);
    if (code === 'forbidden') {
      // A role that was taken away, or only something in this document that the person may not use.
      const failure = await this.reload().then(() => '', codeOf);
      if (isTemporary(failure)) return this.pauseSaving();
      if (this.lostAccess(failure) || this.conflict) return false;
    } else if (this.lostAccess(code)) return false;
    this.sent.pop();
    this.refusal = messageOf(error);
    this.publish();
    return false;
  }

  private lostAccess(code: string): boolean {
    if (code !== 'unauthenticated' && code !== 'forbidden' && code !== 'not_found') return false;
    this.access = code === 'unauthenticated' ? 'logged-out' : 'no-access';
    this.seat.lose();
    if (this.access === 'no-access' && this.unsaved) this.setConflict({ cause: 'access' });
    this.publish();
    return true;
  }

  // ── connection ────────────────────────────────────────────────────────────

  /** Waits before the next try, longer each time. Always true. */
  private async pauseSaving(reason?: string): Promise<true> {
    this.refusal = reason;
    this.saveFailures += 1;
    this.publish();
    await this.naps.sleep(retryAfter(this.saveFailures));
    return true;
  }

  /** After sleep, a lost network or a login in another window: look at once instead of waiting. */
  wake(): void {
    this.follower.lookNow();
    this.naps.wakeAll();
    this.renew();
  }

  private renew(): void { void this.seat.renew(this.saving !== undefined); }

  // ── what others do ────────────────────────────────────────────────────────

  private async observe({ revision, writer, isReconnect }: ProjectNews): Promise<void> {
    if (isReconnect) {
      this.sending.abort(); // It began on the lost connection. If it arrived, its revision says so.
      this.naps.wakeAll();
    }
    const wasLost = this.access !== 'ok';
    this.access = 'ok';
    this.setWriter(writer);
    if (!writer && !this.saving) this.seat.lose(); // It ended while this machine slept.
    if (this.writer || !(this.saving || this.seat.isTaken)) { // Otherwise the answer to our own save tells the rest.
      // The server also ends the connection when the role changes.
      if (wasLost || isReconnect || (revision !== this.revision && !this.isOwnSave(revision))) await this.reload();
      if (this.writer && this.unsaved && !this.conflict) {
        this.setConflict({ cause: 'writer', writer: this.writer });
      } else if (this.conflict?.cause === 'writer' && !this.writer) {
        this.setConflict(null); // They left without changing anything, so ours can go on.
      }
      if (this.unsaved && !this.conflict) this.saveSoon();
    }
    this.publish();
  }

  private setWriter(writer: WriterInfo | null): void {
    this.isSuccessor = writer?.clientId !== undefined && writer.clientId === this.predecessor;
    this.writer = this.isSuccessor || writer?.clientId === this.options.clientId ? null : writer;
    if (this.writer) this.seat.lose();
  }

  /** Shows what the server has now, unless changes wait here. */
  private async reload(): Promise<void> {
    const project = await this.read();
    const shown = this.doc;
    this.role = project.role;
    const isNew = project.revision !== this.revision && !this.isOwnSave(project.revision);
    if (this.unsaved && isNew) return this.setConflict({ cause: 'changed' });
    if (this.unsaved && this.role === 'viewer') return this.setConflict({ cause: 'access' });
    if (this.conflict?.cause === 'access') this.setConflict(null); // They may edit again.
    if (this.unsaved || !isNew) return; // Showing it again would clear what can be undone.
    this.accept(project);
    this.doc = keepSelection(this.doc, shown);
    this.feed.send(this.doc, shown);
  }

  // ── decisions of the person ───────────────────────────────────────────────

  private setConflict(conflict: Conflict | null): void {
    if (!this.conflict || !conflict) this.conflictHidden = false;
    this.conflict = conflict;
    this.publish();
  }

  /** "Decide later": the changes stay in this browser, and the project cannot be edited until then. */
  hideConflict(hidden = true): void {
    this.conflictHidden = hidden;
    this.publish();
  }

  /** Stores the unsaved changes as a new project. Returns its id. */
  async saveAsCopy(name: string): Promise<string> {
    const { projectId } = await this.options.call('import_project_document', { name, doc: this.doc });
    this.discard();
    return projectId;
  }

  /** Drops the unsaved changes and shows what the server has, if the person may still see it. */
  async useServerVersion(): Promise<void> {
    const project = await this.readIfAllowed();
    const shown = this.doc;
    this.discard();
    if (!project) return;
    this.accept(project);
    this.feed.send(this.doc, shown);
    this.publish();
  }

  private discard(): void {
    this.unsaved = false;
    this.sent = [];
    this.saveFailures = 0;
    this.refusal = undefined;
    void this.draft.forget();
    this.setConflict(null);
  }

  /** Takes the project from whoever edits it now. Unsaved changes made here follow. */
  async takeOver(): Promise<void> {
    try {
      await this.seat.take(this.revision, true);
    } catch (error) {
      if (codeOf(error) !== 'stale_revision') throw error;
      if (this.unsaved) return this.setConflict({ cause: 'changed' });
      await this.reload(); // They saved a moment ago.
      await this.seat.take(this.revision, true);
    }
    this.seat.used();
    this.writer = null;
    this.setConflict(null);
    if (this.unsaved) this.save();
  }

  // ── where the person is ───────────────────────────────────────────────────

  viewChanged(): void { this.view.changed(); }

  /** Sends a change at once, before the player goes. */
  reportView(): void { this.view.report(); }

  /** For the moment a page is left: what is still worth telling the server. */
  takeView(): ReturnType<ViewReporter['take']> { return this.view.take(); }

  /** The lease to give back, unless changes still need it. */
  takeLease(): ReturnType<WriterSeat['leave']> { return this.unsaved ? null : this.seat.leave(); }

  /** Writes the unsaved changes to this browser's storage at once. */
  keepDraft(): Promise<void> { return this.draft.keep(); }

  /** Stops everything. Unsaved changes stay in this browser for the next time. */
  close(): void {
    if (this.closed.signal.aborted) return;
    void this.draft.keep();
    this.view.report();
    if (!this.unsaved) void this.seat.release();
    this.closed.abort();
    clearTimeout(this.saveTimer);
    clearInterval(this.renewTimer);
    this.naps.wakeAll();
    this.listeners.clear();
    this.feed.clear();
  }
}
