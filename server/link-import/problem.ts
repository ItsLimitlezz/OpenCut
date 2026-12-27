// Turns what yt-dlp says into one of the few reasons that a person can do something about.
import { LINK_PROBLEMS, type LinkProblem } from '../../shared/link-import.ts';

export class LinkImportError extends Error {
  readonly code: LinkProblem;

  constructor(code: LinkProblem, options?: ErrorOptions) {
    super(LINK_PROBLEMS[code], options);
    this.name = 'LinkImportError';
    this.code = code;
  }
}

/** In this order: the message about a robot also asks for a login, and a region is often called "not available" too. */
const SIGNS: readonly (readonly [LinkProblem, RegExp])[] = [
  ['drm', /\bDRM\b/i],
  ['robot_check', /not a bot|captcha|too many requests|HTTP Error 429/i],
  ['region', /geo.?restrict|(in|from|for) your (country|region|location)|not available in your/i],
  ['live', /live event will|premieres? in|is not currently live|is offline|live stream|has not started/i],
  // YouTube adds that the few people who may see it can sign in.
  ['unavailable', /\bprivate video|video is private/i],
  ['login', /log.?in\b|sign in|cookies|--username|credentials|registered users|members.only|join this channel|subscribers?.only|confirm your age|authenticat|requires? (payment|purchase)|HTTP Error 401/i],
  ['unavailable', /private|(has been|was) (removed|deleted)|unavailable|no longer available|terminated|does not exist|not exist|not found|HTTP Error (404|410)/i],
  ['unsupported', /unsupported url|no video|no media|no (video )?formats|is not a valid url|there('s| is) no/i],
  ['disk_full', /no space left/i],
  ['unreachable', /timed out|timeout|refused|unreachable|reset by peer|failed to resolve|name or service|temporary failure|getaddrinfo|HTTP Error 5\d\d|proxy ?error|tunnel connection failed/i],
  ['outdated', /unable to extract|please report|latest version|signature|nsig|challenge|HTTP Error 403|unable to download|requested format is not available|failed to parse|unexpected/i],
];

/** `output` is what yt-dlp wrote. Only its errors count: a warning may be about something that did not matter. */
export function problemOf(output: string): LinkProblem {
  const errors = output.split('\n').filter((line) => /^ERROR\b/.test(line)).join('\n');
  return SIGNS.find(([, sign]) => sign.test(errors))?.[0] ?? 'failed';
}
