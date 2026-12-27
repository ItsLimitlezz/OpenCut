// "Import from a link": what the page, the agents and the server say to each other about the page of a video.

export const LINK_QUALITIES = ['best', '1080p', '720p', 'audio'] as const;
export type LinkQuality = (typeof LINK_QUALITIES)[number];
export const isLinkQuality = (value: unknown): value is LinkQuality => LINK_QUALITIES.includes(value as LinkQuality);

/** Why a link could not be imported, in English for agents and logs. The page has its own words for each. */
export const LINK_PROBLEMS = {
  unavailable: 'This video is private, or it was removed.',
  region: 'This video is not available in the region of this computer or server.',
  login: 'This page needs a login. The app does not sign in anywhere; get the file in another way and upload it.',
  robot_check: 'The site takes this computer or server for a robot and asks for a login. Try again later, or upload the file.',
  unsupported: 'No video was found on this page, or the site is not supported.',
  drm: 'This video is copy-protected, so it cannot be downloaded.',
  live: 'This is a live stream or has not started yet. Try again once the recording is there.',
  playlist: 'This link leads to a list of several videos. Use the link of one video.',
  outdated: 'The site did not answer as expected. Sites change often: an update of yt-dlp usually helps. An admin can start it in the import dialog.',
  too_large: 'This video is larger than the import limit. Choose a lower quality.',
  timeout: 'The download took too long and was stopped.',
  blocked_address: 'This link leads to an address that is not on the public internet, so it was not opened.',
  unreachable: 'The site could not be reached. Check the link and the connection.',
  disk_full: 'There is not enough free disk space.',
  tool_missing: 'yt-dlp, the program that reads such pages, is missing and could not be fetched.',
  not_media: 'What was downloaded is not a media file that the editor can use.',
  failed: 'The video could not be downloaded.',
} as const;
export type LinkProblem = keyof typeof LINK_PROBLEMS;
export const isLinkProblem = (value: unknown): value is LinkProblem => typeof value === 'string' && Object.hasOwn(LINK_PROBLEMS, value);

/** The file name of a video with this title, which works on every system. */
export const linkFilename = (title: string, extension: string): string => (
  `${title.replace(/[\\/:*?"<>|]+/g, '-').replace(/^[.\s-]+/, '') || 'video'}${extension}`
);

export interface LinkChoice {
  readonly quality: LinkQuality;
  /** Size of the download in bytes, if the site says it. */
  readonly bytes?: number;
  /** Lines of the picture that this choice gives. */
  readonly height?: number;
}

/** What is behind a link. */
export type LinkPreview =
  | { readonly kind: 'media'; readonly filename: string; readonly bytes?: number }
  | {
    readonly kind: 'page';
    readonly title: string;
    readonly site?: string;
    readonly durationSeconds?: number;
    /** The picture itself, as a data URL: the page of the editor loads nothing from other sites. */
    readonly thumbnail?: string;
    readonly choices: readonly LinkChoice[];
  };

export interface LinkProgress {
  /** `tool` fetches yt-dlp itself, on first use. `finish` joins picture and sound and puts the file into the library. */
  readonly phase: 'tool' | 'look' | 'download' | 'finish';
  /** 0 to 1, if known. */
  readonly ratio?: number;
  readonly bytes?: number;
}

/** What POST /api/import-url answers. */
export interface ImportedLink {
  readonly ok: true;
  readonly path: string;
  readonly bytes: number;
  readonly contentHash?: string;
  readonly contentType?: string;
  readonly filename: string;
  readonly sourceUrl: string;
  readonly probe?: unknown;
  /** Only for the page of a video: its title and its own address. */
  readonly title?: string;
  readonly sourcePage?: string;
}
export interface FailedLink { readonly ok: false; readonly error: string; readonly code?: string }

/** With `Accept: application/x-ndjson` the answer is one of these per line. */
export type LinkEvent = { readonly progress: LinkProgress } | ImportedLink | FailedLink;

export interface LinkToolStatus {
  /** Null while there is none: the desktop app fetches it on first use. */
  readonly version: string | null;
  readonly source: 'override' | 'updated' | 'built-in' | null;
  /** Whether the app may replace it. */
  readonly canUpdate: boolean;
}
