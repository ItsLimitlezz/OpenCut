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

/**
 * For an admin: GET answers { folders } with every ApprovedFolder, and with ?folder=<name>&path=<path> an ApprovedFolderListing.
 * POST with an ApprovedPath and a `name` makes a folder there and answers its ApprovedPath.
 */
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
  /** False for the place of a disk or NAS that is away. */
  readonly reachable?: false;
}

/**
 * Why the server cannot write into a folder. owner: it belongs to somebody else. mount: its disk knows no owners, and an
 * option of the mount decides. read-only: the disk, or the approval.
 */
export type FolderWriteProblem = 'owner' | 'mount' | 'read-only';

export interface ApprovedFolderListing extends ApprovedPath {
  /** Folders and media files only. */
  readonly entries: readonly ApprovedFolderEntry[];
  /** There are more than one answer has. */
  readonly truncated: boolean;
  readonly cannotWrite?: FolderWriteProblem;
}

/** For an admin: GET says where the server keeps its files, POST with a ServerStorageChange moves them and answers { move }. */
export const SERVER_STORAGE_PATH = '/api/server-storage';
/** While the server moves its files it knows nobody. The page then shows with this parameter that it may ask. */
export const MOVE_PARAM = 'move';

/**
 * fixed: the configuration names the folders. busy: there are unfinished jobs, or another program uses the library.
 * no-links: the disk cannot do what media needs. import-folder: everybody may import from there. changed: another
 * program wrote to the library meanwhile.
 */
export const SERVER_STORAGE_ERRORS = [
  'fixed', 'busy', 'low-space', 'occupied', 'network-disk', 'no-links', 'import-folder', 'unreachable', 'changed', 'failed',
] as const;
export type ServerStorageError = typeof SERVER_STORAGE_ERRORS[number];

/** The folders in which the server makes its own. Null: projects on its own disk, and media beside the projects. */
export interface ServerStorageChange {
  readonly projects: ApprovedPath | null;
  readonly media: ApprovedPath | null;
}

export interface ServerStorage extends ServerStorageChange {
  /** The configuration of the server names the folders, so nobody can change them here. */
  readonly fixed: boolean;
  /** Null if unknown. */
  readonly freeBytes: { readonly projects: number | null; readonly media: number | null };
  /** Exports and other jobs that have to end before a move. */
  readonly jobs: number;
  /** Why the last move did not happen. Everything stayed where it was. */
  readonly error: ServerStorageError | null;
}

/** The answer to the same question while the files are being moved. No total yet: it is about to begin. */
export interface ServerMoveProgress {
  readonly moving: { readonly phase: 'copying' | 'switching'; readonly doneBytes: number; readonly totalBytes: number };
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

/** For an admin: POST { folder, paths } finds the media files behind files and folders of an approved folder. Answers a ServerMediaScan. */
export const SERVER_MEDIA_SCAN_PATH = '/api/server-import/scan';

export interface ServerMediaFile {
  /** In the approved folder. */
  readonly path: string;
  readonly name: string;
  /** From the chosen folder, which is the first, to the one that the file is in. Empty for a file that was chosen itself. */
  readonly folders: readonly string[];
  readonly size: number;
  readonly modifiedAt: number;
}

export interface ServerMediaScan {
  readonly files: readonly ServerMediaFile[];
  /** How many files are of another type, and how many folders the server may not open. */
  readonly unsupported: number;
  readonly unreadable: number;
}

/**
 * For an admin: POST a ServerImportRequest makes one file ready for a project, without changing the project.
 * A long video takes minutes, so the answer is a line of JSON now and then, each a ServerImportLine. The last
 * one has the outcome. Hanging up cancels the import.
 */
export const SERVER_IMPORT_PATH = '/api/server-import';

export type ServerImportRequest = { readonly projectId: string; readonly knownHashes: readonly string[] } & (
  ApprovedPath | { readonly url: string });

/**
 * away: the disk or NAS does not answer. library: the server keeps its own media there. unreadable: the server may not read the file. unsupported: a type that it
 * does not know. broken: it cannot decode it. link: the address is not allowed, or nothing usable is there.
 */
export type ServerImportReason = 'away' | 'library' | 'unreadable' | 'unsupported' | 'broken' | 'link';

export type ServerImportLine =
  /** From 0 to 1, or null while nobody can tell. */
  | { readonly progress: number | null }
  | { readonly published: EditorOperations['publish_upload'][1] }
  | { readonly duplicate: true }
  | { readonly code: string; readonly error: string; readonly reason?: ServerImportReason };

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
