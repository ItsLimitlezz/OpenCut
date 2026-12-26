// What the web editor and its server say to each other. The page learns from HOSTED_META that it is
// hosted, before it touches any storage of the browser.
import type { DirectoryImportMediaKind } from './directory-import.ts';

/** Name of a meta element whose content is a HostedPage as JSON. */
export const HOSTED_META = 'openchatcut-hosted';

export interface HostedPage {
  readonly user: { readonly id: string; readonly login: string; readonly name: string; readonly isAdmin: boolean };
}

/** For an admin: GET says how it stands, POST with { action } asks the helper on the machine to do something. */
export const SERVER_UPDATE_PATH = '/api/server-update';
export type ServerUpdateAction = 'check' | 'update';

export interface ServerVersion {
  readonly commit: string;
  readonly date: string;
}

/**
 * offline: the repository did not answer. own-changes: the checkout on the machine was changed by hand.
 * no-branch: it follows no branch that still exists. failed: the last update, and the version from before runs.
 */
export const SERVER_UPDATE_ERRORS = ['offline', 'own-changes', 'no-branch', 'failed'] as const;

export interface ServerUpdate {
  /** Whether docker/update-helper.sh runs. Only then the rest is known, and the button works. */
  readonly helper: boolean;
  readonly phase: 'idle' | 'checking' | 'updating';
  readonly installed: ServerVersion | null;
  /** Newer than the installed one and ready to download. */
  readonly latest: ServerVersion | null;
  /** How many changes it brings, and what the newest of them are called. */
  readonly count: number;
  readonly titles: readonly string[];
  /** There is a newer one, but its image is not finished. */
  readonly building: boolean;
  readonly error: typeof SERVER_UPDATE_ERRORS[number] | null;
  /** The last lines of the update that failed. */
  readonly detail: readonly string[];
  /** Exports and other jobs that an update interrupts. They go on afterwards. */
  readonly jobs: number;
}

/** For an admin: GET answers { folders } with every ApprovedFolder, and with ?folder=<name>&path=<path> an ApprovedFolderListing. */
export const APPROVED_FOLDERS_PATH = '/api/approved-folders';

/** A folder on the machine of the server that its operator approved with docker/folders.sh. */
export interface ApprovedFolder {
  readonly name: string;
  readonly writable: boolean;
  /** Not while its disk or NAS is away, or closed to the server. */
  readonly reachable: boolean;
}

/** Something in an approved folder. `path` has slashes and none at its ends. It is empty for the approved folder itself. */
export interface ApprovedPath {
  readonly folder: string;
  readonly path: string;
}

export interface ApprovedFolderEntry {
  readonly name: string;
  readonly kind: DirectoryImportMediaKind | 'directory';
  readonly size?: number;
}

export interface ApprovedFolderListing extends ApprovedPath {
  /** Folders and media files only. */
  readonly entries: readonly ApprovedFolderEntry[];
  /** There are more than one answer has. */
  readonly truncated: boolean;
}

/**
 * For an admin: GET answers { files } with every UnusedMedia, POST with { names } deletes those of them that still
 * nothing uses and answers a MediaCleanupResult.
 */
export const MEDIA_CLEANUP_PATH = '/api/media-cleanup';

/** A file on the server that no project, version, job, proposal or extension uses, and that is older than a day. */
export interface UnusedMedia {
  readonly name: string;
  readonly bytes: number;
  readonly mtimeMs: number;
  /** Only the name of a file elsewhere on the server, which stays. */
  readonly isReference?: boolean;
}

export interface MediaCleanupResult {
  readonly deleted: number;
  readonly bytes: number;
  /** In use by now. */
  readonly kept: number;
  readonly failed: number;
}

/** GET answers { projects } with the TrashedProject of everybody who asks. POST with { projectId } deletes one of them for good. */
export const TRASH_PATH = '/api/trash';

export interface TrashedProject {
  readonly id: string;
  readonly name: string;
  readonly deletedAt: number;
  /** An owner or an admin. */
  readonly mayPurge: boolean;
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
