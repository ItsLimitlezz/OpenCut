// Learns at once when somebody else changes a project or starts to edit it, and whether the server is there.
import type { WriterInfo } from '../../shared/hosted-editor';
import type { CallOperation } from './headlessClient';
import { Naps } from './naps';
import { retryAfter } from './retry';

const WATCH_MS = 25_000;
/** An answer that is this late does not come any more: a dead connection can stay silent for a quarter of an hour. */
const LATE_MS = 20_000;

export interface ProjectNews {
  readonly revision: string;
  readonly writer: WriterInfo | null;
  /** The first answer after a failure. */
  readonly isReconnect: boolean;
}

export class Follower {
  failures = 0;
  private readonly call: CallOperation;
  private readonly projectId: string;
  private readonly closed: AbortSignal;
  private readonly onNews: (news: ProjectNews) => Promise<void>;
  private readonly onFailure: (error: unknown) => void;
  private readonly naps = new Naps();
  private seen: { readonly revision: string; readonly writerEpoch?: number } = { revision: '' };
  private watching = new AbortController();

  constructor(options: {
    readonly call: CallOperation;
    readonly projectId: string;
    readonly closed: AbortSignal;
    /** After every answer, also when nothing changed. If it fails, the same news come again. */
    readonly onNews: (news: ProjectNews) => Promise<void>;
    readonly onFailure: (error: unknown) => void;
  }) {
    this.call = options.call;
    this.projectId = options.projectId;
    this.closed = options.closed;
    this.onNews = options.onNews;
    this.onFailure = options.onFailure;
  }

  async run(revision: string): Promise<void> {
    this.seen = { revision };
    while (!this.closed.aborted) {
      this.watching = new AbortController();
      const { signal } = this.watching;
      try {
        await this.look(AbortSignal.any([this.closed, signal]));
      } catch (error) {
        if (this.closed.aborted) return;
        if (signal.aborted) continue;
        this.failures += 1;
        this.onFailure(error);
        await this.naps.sleep(retryAfter(this.failures));
      }
    }
  }

  private async look(signal: AbortSignal): Promise<void> {
    const { seen, projectId } = this;
    const started = Date.now();
    // Without waiting at first, to learn the epoch, and after a failure, to know soon whether it works again.
    const waitMs = this.failures || seen.writerEpoch === undefined ? 0 : WATCH_MS;
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), waitMs + LATE_MS);
    const { revision, writer, writerEpoch } = await this.call('watch_project', {
      projectId, afterRevision: seen.revision, writerEpoch: seen.writerEpoch, waitMs,
    }, AbortSignal.any([signal, late.signal])).finally(() => clearTimeout(timer));
    const isReconnect = this.failures > 0;
    this.failures = 0;
    await this.onNews({ revision, writer, isReconnect });
    this.seen = { revision, writerEpoch };
    // A server that is about to stop answers early. Do not turn that into a flood.
    const isNew = revision !== seen.revision || writerEpoch !== seen.writerEpoch;
    if (!isNew && Date.now() - started < 1_000) await this.naps.sleep(1_000);
  }

  /** Asks again now instead of waiting for an answer that may never come. */
  lookNow(): void {
    this.watching.abort();
    this.naps.wakeAll();
  }
}
