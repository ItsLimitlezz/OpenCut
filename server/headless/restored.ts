// What a restore makes of the records of agent runs. The server that the backup is from may have gone
// on since, or may still be running, so nothing that costs money or leaves this machine may start here.
import type { ActionRecord } from './agent-actions.ts';
import type { QuestionRecord } from './agent-questions.ts';

const WITHDRAWN = 'This request came back with a backup, so it can no longer be approved: it may have been approved and sent since the backup was made. Look at the account of the provider before you have it requested again.';
const RUN_ENDS = 'This run came back with a backup before it had finished. It does not go on, because the original may have gone on since, and the same work would be paid twice. Look at what the original did, then start a new run.';

/**
 * Nobody had approved a pending one in the backup, but somebody may have done so since. One that is
 * "submitting" stays so: the next start only asks the provider about it, as after a crash, and never sends it.
 */
export function restoredAction(action: ActionRecord): ActionRecord {
  return action.status === 'pending' ? { ...action, status: 'withdrawn', message: WITHDRAWN } : action;
}

/** Its run ends, so an answer would reach nobody. */
export function restoredQuestion(question: QuestionRecord): QuestionRecord {
  return question.status === 'pending' ? { ...question, status: 'withdrawn' } : question;
}

/** The part of a run record that a restore works with. */
export interface RestorableRun {
  /** "completed", "failed" and "cancelled" are final. Any other may go on, also a paused one. */
  readonly status: string;
  /** Set when a backup brought the unfinished run back. */
  readonly restoredAt?: number;
}

export function restoredRun<Run extends RestorableRun>(run: Run, now: number): Run {
  return ['completed', 'failed', 'cancelled'].includes(run.status) ? run : { ...run, restoredAt: now };
}

/** Why an unfinished run must end at the next start, for the person. Undefined if it may go on. */
export function whyRestoredRunEnds({ restoredAt }: RestorableRun): string | undefined {
  return restoredAt === undefined ? undefined : RUN_ENDS;
}
