// Which of the many versions of a video is fetched. The editor works with H.264 and AAC in MP4 as they are, so
// up to 1080p those win; above that sites have only newer codecs, which the import then converts.
import type { LinkChoice, LinkQuality } from '../../shared/link-import.ts';

/** Only what goes over HTTP, and so through the checked proxy. */
const OVER_HTTP = '[protocol~="^(https?|m3u8(_native)?|http_dash_segments)$"]';
const PICTURE_ORDER = 'fps,hdr:sdr,vcodec:h264,acodec:aac';

/** The arguments of yt-dlp for a choice. The library takes MP4, MOV and WebM; other containers are changed without converting. */
export function formatArgs(quality: LinkQuality): string[] {
  if (quality === 'audio') {
    return ['-f', `ba${OVER_HTTP}/b${OVER_HTTP}`, '-S', 'lang,quality,acodec:aac', '-x', '--audio-format', 'best'];
  }
  const lines = quality === 'best' ? 'res' : `res:${parseInt(quality, 10)}`;
  return [
    '-f', `bv*${OVER_HTTP}+ba${OVER_HTTP}/b${OVER_HTTP}`, '-S', `lang,${lines},${PICTURE_ORDER}`,
    '--merge-output-format', 'mp4', '--remux-video', 'mp4>mp4/mov>mov/webm>webm/mp4',
  ];
}

/** What yt-dlp knows about one version of a video. */
export interface PageFormat {
  readonly protocol?: string | null;
  readonly vcodec?: string | null;
  readonly acodec?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly fps?: number | null;
  readonly filesize?: number | null;
  readonly filesize_approx?: number | null;
}

const has = (codec: string | null | undefined) => codec !== 'none';
/** As for yt-dlp: the shorter side, so that a video for phones counts like any other. */
const linesOf = ({ width, height }: PageFormat) => (width && height ? Math.min(width, height) : height ?? 0);
const sizeOf = ({ filesize, filesize_approx }: PageFormat) => filesize ?? filesize_approx ?? undefined;
const isH264 = ({ vcodec }: PageFormat) => /^(avc|h264)/.test(vcodec ?? '');
const isAac = ({ acodec }: PageFormat) => /^(mp4a|aac)/.test(acodec ?? '');

/** The last best one: yt-dlp lists the better version later. */
function bestOf(formats: readonly PageFormat[], rank: (format: PageFormat) => readonly number[]): PageFormat | undefined {
  let best: PageFormat | undefined;
  let bestRank: readonly number[] = [];
  for (const format of formats) {
    const own = rank(format);
    const difference = own.map((value, index) => value - (bestRank[index] ?? -Infinity)).find((value) => value !== 0) ?? 0;
    if (!best || difference >= 0) [best, bestRank] = [format, own];
  }
  return best;
}

/** What to offer, with an estimate of the size: the program itself decides at the download, by the same order. */
export function choicesOf(all: readonly PageFormat[]): LinkChoice[] {
  const formats = all.filter(({ protocol }) => /^(https?|m3u8(_native)?|http_dash_segments)$/.test(protocol ?? 'https'));
  const pictures = formats.filter(({ vcodec }) => has(vcodec));
  const sounds = formats.filter(({ vcodec, acodec }) => !has(vcodec) && has(acodec));
  const sound = bestOf(sounds, (format) => [Number(isAac(format))]);
  const most = Math.max(0, ...pictures.map(linesOf));
  const choices: LinkChoice[] = [];
  for (const [quality, limit] of [['best', Infinity], ['1080p', 1080], ['720p', 720]] as const) {
    // Where a video has no more lines than that, the choice would be the same as the best.
    if (!pictures.length || (limit !== Infinity && most <= limit)) continue;
    const within = pictures.filter((format) => linesOf(format) <= limit);
    const picture = bestOf(within.length ? within : pictures, (format) => [
      within.length ? linesOf(format) : -linesOf(format), format.fps ?? 0, Number(isH264(format)),
    ])!;
    const parts = has(picture.acodec) || !sound ? [picture] : [picture, sound];
    const sizes = parts.map(sizeOf);
    choices.push({
      quality,
      ...(linesOf(picture) ? { height: linesOf(picture) } : {}),
      ...(sizes.every((size) => size !== undefined) ? { bytes: sizes.reduce<number>((sum, size) => sum + size!, 0) } : {}),
    });
  }
  const spoken = sound ?? pictures.find(({ acodec }) => has(acodec));
  if (spoken) choices.push({ quality: 'audio', ...(sound && sizeOf(sound) ? { bytes: sizeOf(sound) } : {}) });
  return choices.length ? choices : [{ quality: 'best' }];
}
