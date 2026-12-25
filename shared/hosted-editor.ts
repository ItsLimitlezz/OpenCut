// What the web editor and its server say to each other. The page learns from HOSTED_META that it is
// hosted, before it touches any storage of the browser.

/** Name of a meta element whose content is a HostedPage as JSON. */
export const HOSTED_META = 'openchatcut-hosted';

export interface HostedPage {
  readonly user: { readonly id: string; readonly login: string; readonly name: string; readonly isAdmin: boolean };
}

/** Header that names the project of a request whose address does not. */
export const PROJECT_HEADER = 'x-openchatcut-project';

/**
 * Header with the id of the person a page was made for. The cookie belongs to the browser: once somebody
 * else logs in there, an older window would otherwise go on under the new name. The server refuses it then.
 */
export const USER_HEADER = 'x-openchatcut-user';

/** Only one window at a time may save a project. Its lease ends by itself when the window is gone. */
export interface WriterLease {
  readonly projectId: string;
  /** Chosen by the window and kept over a reload. */
  readonly clientId: string;
  /** Grows with every new writer, so that a late save of an earlier one is refused. */
  readonly epoch: number;
  readonly expiresAt: number;
}

export interface WriterInfo {
  /** Name of the person or key. */
  readonly name: string;
  readonly isYou: boolean;
  /** Undefined for an agent or another process. */
  readonly clientId?: string;
}

/** Where somebody was in a project, to go on there on another machine. */
export interface EditorView {
  readonly timelineId: string;
  readonly frame: number;
  readonly zoom?: number;
}

export interface OpenProjectResult {
  readonly doc: unknown;
  readonly revision: string;
  readonly name: string;
  readonly role: 'owner' | 'editor' | 'viewer';
  readonly writer: WriterInfo | null;
  readonly view: EditorView | null;
}

/** Arguments and results of the operations at /api/headless/v1/<name> that only the editor uses. */
export interface EditorOperations {
  open_project: [{ projectId: string }, OpenProjectResult];
  /** Answers when the revision or the writer differs from what the caller knows, or after waitMs. */
  watch_project: [{ projectId: string; afterRevision: string; writerEpoch?: number; waitMs: number }, { revision: string; writer: WriterInfo | null; writerEpoch: number }];
  read_version_document: [{ projectId: string; versionId: string }, { doc: unknown }];
  save_editor_view: [{ projectId: string } & EditorView, { saved: true }];
  /** 409 writer_active with details {writer} when somebody else has it and takeover is not set. */
  claim_writer: [{ projectId: string; clientId: string; expectedRevision: string; takeover?: boolean }, WriterLease];
  renew_writer: [{ projectId: string; clientId: string; epoch: number }, WriterLease];
  release_writer: [{ projectId: string; clientId: string; epoch: number }, { released: boolean }];
  /** 409 stale_revision with details {currentRevision}, 409 writer_lost when the lease is no longer this one. */
  save_project: [{ projectId: string; clientId: string; epoch: number; expectedRevision: string; doc: unknown }, { revision: string }];
  update_project: [{ projectId: string; name?: string; description?: string; trashed?: boolean }, { updated: true }];
  import_project_document: [{ name: string; doc: unknown }, { projectId: string; revision: string }];
  /** Stores a finished upload in the media library without touching the project. */
  publish_upload: [{ projectId: string; uploadId: string }, { src: string; contentHash: string; name: string; metadata: Record<string, unknown> }];
  /** Prepares light copies for the preview, also after the window closes. */
  prepare_previews: [{ projectId: string; names: string[]; profile: '720p' | '1080p' }, { ready: string[]; preparing: string[] }];
}
