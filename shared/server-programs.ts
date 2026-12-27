/** A program of somebody else, such as Claude Code or Codex, that an admin installs on the server from the settings. */
export interface ServerInstall {
  readonly running: boolean;
  /** Why the last attempt failed. */
  readonly error?: string;
}
