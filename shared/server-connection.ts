// "Connect to a server" in the desktop app: what its page, its main process and the page of the server agree on.

export const SERVER_CHANNELS = {
  connect: 'openchatcut:server-connect',
  giveUp: 'openchatcut:server-give-up',
  lost: 'openchatcut:server-lost',
} as const;

/** Part of the user agent in the window of a server. Its page offers the way back to the app by this, and by nothing else. */
export const SERVER_WINDOW = 'OpenChatCutServerWindow';

/** The certificate of the server is its own, and the person has not accepted it, or accepted another one before. */
export interface UnknownCertificate {
  readonly state: 'unknown-certificate';
  readonly host: string;
  /** SHA-256 in pairs, as docker/web-fingerprint.sh prints it. */
  readonly fingerprint: string;
  readonly isChanged: boolean;
}

export type ServerProblem = 'bad-address' | 'unreachable' | 'not-openchatcut' | 'bad-certificate' | 'needs-restart' | 'stopped';

export type ServerAnswer =
  | { readonly state: 'opened'; readonly origin: string }
  | { readonly state: ServerProblem }
  | UnknownCertificate;

/** The window of a server is gone, because it could not show anything any more. */
export interface LostServer {
  readonly origin: string;
  readonly state: 'unreachable' | 'stopped';
}
