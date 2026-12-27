// The release of yt-dlp that this version of the app was tested with. The server image has it built in, and
// the desktop app fetches it on first use. Sites change often, so an admin can update it from inside the app.
//
// From the release page of VERSION (SHA2-256SUMS, and the sizes from the GitHub API):
//   gh api repos/yt-dlp/yt-dlp/releases/tags/<version> --jq '.assets[] | "\(.name) \(.size) \(.digest)"'
export const YT_DLP_VERSION = '2026.12.12';

export interface YtDlpAsset {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** The standalone programs, which bring Python and the scripts for YouTube (EJS) with them. */
export const YT_DLP_ASSETS: Readonly<Record<string, YtDlpAsset>> = {
  'linux-x64': { name: 'yt-dlp_linux', bytes: 41_443_808, sha256: '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a' },
  'linux-arm64': { name: 'yt-dlp_linux_aarch64', bytes: 40_853_744, sha256: '13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a' },
  'darwin-x64': { name: 'yt-dlp_macos', bytes: 37_929_376, sha256: '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619' },
  'darwin-arm64': { name: 'yt-dlp_macos', bytes: 37_929_376, sha256: '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619' },
  'win32-x64': { name: 'yt-dlp.exe', bytes: 23_676_803, sha256: '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6' },
  'win32-arm64': { name: 'yt-dlp_arm64.exe', bytes: 22_899_179, sha256: '3d672ebda85418e572033f6239c9f93f1c93b0db4f85460a84e62333e3e2a229' },
};

export const YT_DLP_DOWNLOADS = 'https://github.com/yt-dlp/yt-dlp/releases/download';
export const YT_DLP_LATEST = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';

export const ytDlpAsset = (platform: string, arch: string): YtDlpAsset | undefined => YT_DLP_ASSETS[`${platform}-${arch}`];

/** Versions are dates, sometimes with a number behind: 2026.12.12 or 2026.12.12.1. */
export const isYtDlpVersion = (value: unknown): value is string => typeof value === 'string' && /^\d{4}\.\d{1,2}\.\d{1,2}(\.\d{1,8})?$/.test(value);

/** Below zero when `a` is older than `b`. */
export function compareYtDlpVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split('.').map(Number));
  for (let index = 0; index < 4; index += 1) {
    const difference = (left![index] ?? 0) - (right![index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
