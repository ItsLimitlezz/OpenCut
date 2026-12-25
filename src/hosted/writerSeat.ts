// The lease that lets this window save. It is asked for with the first change and given back after a quiet
// minute, so that somebody who only looks does not keep others from editing.
import type { WriterLease } from '../../shared/hosted-editor';
import { OperationError, type CallOperation } from './headlessClient';

const IDLE_MS = 60_000;

export class WriterSeat {
  private readonly call: CallOperation;
  private readonly projectId: string;
  private readonly clientId: string;
  private readonly signal: AbortSignal;
  private lease: WriterLease | undefined;
  private usedAt = 0;

  constructor(call: CallOperation, projectId: string, clientId: string, signal: AbortSignal) {
    this.call = call;
    this.projectId = projectId;
    this.clientId = clientId;
    this.signal = signal;
  }

  get isTaken(): boolean { return this.lease !== undefined; }

  used(): void { this.usedAt = Date.now(); }

  async take(expectedRevision: string, takeover = false, until = this.signal): Promise<WriterLease> {
    const { projectId, clientId } = this;
    this.lease ??= await this.call('claim_writer', {
      projectId, clientId, expectedRevision, ...(takeover ? { takeover } : {}),
    }, AbortSignal.any([this.signal, until]));
    return this.lease;
  }

  /** The server gave it to somebody else, or it ended. */
  lose(): void { this.lease = undefined; }

  /** `isSaving` while a save is on its way, which can take minutes on a slow connection. */
  async renew(isSaving: boolean): Promise<void> {
    const { lease } = this;
    if (!lease) return;
    if (!isSaving && Date.now() - this.usedAt > IDLE_MS) return this.release();
    try {
      const { projectId, clientId } = this;
      await this.call('renew_writer', { projectId, clientId, epoch: lease.epoch }, this.signal);
    } catch (error) {
      // Ended during a long sleep. The next save asks again, and learns whether others have it now.
      if (error instanceof OperationError && error.code === 'writer_lost' && this.lease === lease) this.lose();
    }
  }

  async release(): Promise<void> {
    const lease = this.leave();
    if (lease) await this.call('release_writer', lease).catch(() => undefined);
  }

  /** The arguments with which the lease is given back. */
  leave(): { projectId: string; clientId: string; epoch: number } | null {
    if (!this.lease) return null;
    const { epoch } = this.lease;
    this.lease = undefined;
    return { projectId: this.projectId, clientId: this.clientId, epoch };
  }
}
