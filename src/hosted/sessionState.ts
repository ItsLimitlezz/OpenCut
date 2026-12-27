// What a hosted project tells the page: whether the person can edit, and what is in the way.
import type { ProjectDoc } from '../editor/types';
import type { EditorView, WriterInfo } from '../../shared/hosted-editor';
import type { DraftStore } from './drafts';
import { OperationError, type CallOperation } from './headlessClient';

export interface OpenedProject {
  readonly doc: ProjectDoc;
  readonly name: string;
  readonly view: EditorView | null;
}

export interface ProjectSessionOptions {
  readonly projectId: string;
  readonly clientId: string;
  readonly call: CallOperation;
  readonly drafts: DraftStore;
  /** Brings a stored document to the version of this page, or null when it cannot be read. */
  readonly readDocument: (stored: unknown) => ProjectDoc | null;
  readonly onSaved?: (doc: ProjectDoc) => void;
}

/** Why unsaved changes cannot go to the server as they are. A person decides what happens to them. */
export type Conflict =
  | { readonly cause: 'changed' }
  | { readonly cause: 'writer'; readonly writer: WriterInfo }
  /** `isDeleted`: the project is in the trash or gone, for everybody. */
  | { readonly cause: 'access'; readonly isDeleted?: true };

/** What keeps the person from editing, or their changes from the server. */
export type Notice =
  | { readonly kind: 'viewer' }
  | { readonly kind: 'writer'; readonly writer: WriterInfo }
  /** Unsaved changes wait for a decision, but the person first wants to look around. */
  | { readonly kind: 'undecided' }
  | { readonly kind: 'offline'; readonly unsaved: boolean }
  | { readonly kind: 'logged-out'; readonly unsaved: boolean }
  | { readonly kind: 'no-access' | 'deleted' }
  /** The server answered, but did not store the changes. */
  | { readonly kind: 'refused'; readonly message: string };

export interface SessionState {
  readonly canEdit: boolean;
  /** May never change or export this project, whoever else has it open. */
  readonly isViewer: boolean;
  readonly notice: Notice | null;
  /** Set while the dialog is open. */
  readonly conflict: Conflict | null;
}

type Access = 'ok' | 'logged-out' | 'no-access' | 'deleted';

export interface SessionFacts {
  readonly access: Access;
  readonly isViewer: boolean;
  /** Somebody else, or another window. */
  readonly writer: WriterInfo | null;
  readonly unsaved: boolean;
  readonly conflict: Conflict | null;
  readonly conflictHidden: boolean;
  readonly isOffline: boolean;
  readonly refusal: string | undefined;
}

/** The document that the server sent, for this page. */
export function documentFrom(stored: unknown, readDocument: ProjectSessionOptions['readDocument']): ProjectDoc {
  const doc = readDocument(stored);
  if (!doc) throw new OperationError('unreadable', 'This project was made by a newer version. Update the server, then open it again.');
  return doc;
}

/** What a failed call means for the access to the project, or undefined if it is about something else. */
export const accessAfter = (code: string): Access | undefined => (
  code === 'unauthenticated' ? 'logged-out' : code === 'deleted' ? 'deleted' : code === 'forbidden' || code === 'not_found' ? 'no-access' : undefined);

export const accessConflict = (access: Access): Conflict => ({ cause: 'access', ...(access === 'deleted' ? { isDeleted: true } : {}) });

/** One notice at a time: the one that matters most. */
function noticeOf({ access, isViewer, writer, unsaved, conflict, conflictHidden, isOffline, refusal }: SessionFacts): Notice | null {
  if (access === 'logged-out') return { kind: 'logged-out', unsaved };
  if (conflict) return conflictHidden ? { kind: 'undecided' } : null;
  if (access !== 'ok') return { kind: access };
  if (isOffline) return { kind: 'offline', unsaved };
  if (refusal !== undefined) return { kind: 'refused', message: refusal };
  if (isViewer) return { kind: 'viewer' };
  return writer && { kind: 'writer', writer };
}

export function stateOf(facts: SessionFacts): SessionState {
  const { access, isViewer, writer, conflict, conflictHidden } = facts;
  return {
    canEdit: !isViewer && !writer && !conflict && access === 'ok',
    isViewer,
    notice: noticeOf(facts),
    conflict: conflictHidden ? null : conflict,
  };
}
