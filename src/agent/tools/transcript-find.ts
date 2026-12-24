import type { AgentContext } from '../context';
import { resolveTrackId, trackAlias, type TimelineItem, type TimelineState } from '../../editor/types';
import { sourceFramesToTimelineFrames, sourceWindowForTimelineRange } from '../../editor/sourceLimit';
import { itemEditOpts, itemWindow, keptSegments, wordTimelineFrame, type EditOpts } from '../../transcript/edit';
import { hasOperationalTranscript, msToFrame, type TranscriptWord } from '../../transcript/types';

// find_transcript — Parameter surface: query (required) + asset / track / fuzzy /
// includeWordTimestamps/limit. Time coordinate query: Locate when a sentence was spoken, and
// B-roll/MG/marker/overlay anchor to that moment. The timeline mode respects clipping (deleting words no longer hits);
// Asset mode checks asset RAW transcription (library query, ignores clipping). Word→frame conversion is shared with the playback layer
// keptSegments to keep word frames consistent. The transcriptSegments of markers are also reused
// makeWordFrameMapper, the two anchoring semantics are always consistent.

type Args = Record<string, unknown>;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
/** Fuzzy mode: The maximum number of non-query words (filler words "uh," etc.) tolerated between adjacent query tokens. */
const FUZZY_MAX_SKIP = 3;

export function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, ' ').trim();
}

/** Locate a phrase in a word list; returns the first covering [start, start+count) run. */
export function findPhrase(words: TranscriptWord[], query: string): { start: number; count: number } | null {
  const q = normalize(query);
  if (!q) return null;
  let joined = '';
  const charWord: number[] = [];
  words.forEach((w, i) => {
    const t = normalize(w.text);
    if (!t) return;
    if (joined) { joined += ' '; charWord.push(-1); }
    for (const ch of t) { joined += ch; charWord.push(i); }
  });
  const pos = joined.indexOf(q);
  if (pos < 0) return null;
  const s = charWord[pos];
  const e = charWord[pos + q.length - 1];
  if (s === undefined || e === undefined || s < 0 || e < 0) return null;
  return { start: s, count: e - s + 1 };
}

// ── word → timeline frame mapping (the same set of keptSegments mathematics as the TimelineComposition playback layer)──

/** Word-level frame mapping of a clip: gi → timeline {fromFrame,toFrame}; deleted/compressed words → null. */
export function makeWordFrameMapper(item: TimelineItem, fps: number): (gi: number) => { fromFrame: number; toFrame: number } | null {
  if (!hasOperationalTranscript(item)) return () => null;
  const words = item.transcript ?? [];
  const deleted = new Set(item.deletedWordIdx ?? []);
  if (item.kind !== 'audio') {
    // Everything but audio plays its source without a break, also through deleted words.
    const window = sourceWindowForTimelineRange(item, 0, item.durationInFrames);
    return (gi: number) => {
      const w = words[gi];
      const fromFrame = w && !deleted.has(gi) ? wordTimelineFrame(item, w, fps) : null;
      if (fromFrame === null) return null;
      const played = Math.min(msToFrame(w!.end, fps), window.endFrame) - window.startFrame;
      return { fromFrame, toFrame: Math.max(fromFrame, item.startFrame + Math.round(sourceFramesToTimelineFrames(item, played))) };
    };
  }
  // The trimmed words no longer produce frame bits (consistent with the playback layer)
  const opts: EditOpts = { ...itemEditOpts(item), window: itemWindow(item) };
  const segs = keptSegments(words, deleted, fps, item.startFrame, opts);
  return (gi: number) => {
    const w = words[gi];
    if (!w || deleted.has(gi)) return null;
    const wS = msToFrame(w.start, fps);
    const wE = msToFrame(w.end, fps);
    const seg = segs.find((s) => wS >= s.srcStartFrame && wS < s.srcEndFrame)
      ?? segs.find((s) => wS < s.srcEndFrame && wE > s.srcStartFrame);
    if (!seg) return null;
    const fromFrame = seg.fromFrame + (Math.max(wS, seg.srcStartFrame) - seg.srcStartFrame);
    const toFrame = seg.fromFrame + (Math.min(wE, seg.srcEndFrame) - seg.srcStartFrame);
    return { fromFrame, toFrame: Math.max(fromFrame, toFrame) };
  };
}

// ── Matcher (default continuous matching / fuzzy token sliding window)──

interface SearchWord { gi: number; text: string; norm: string; start: number; end: number }
interface MatchPos { from: number; to: number } // positions in the SearchWord view

function searchView(words: TranscriptWord[], isPlayed: (gi: number) => boolean = () => true): SearchWord[] {
  const out: SearchWord[] = [];
  words.forEach((w, gi) => {
    if (!isPlayed(gi)) return;
    out.push({ gi, text: w.text, norm: normalize(w.text), start: w.start, end: w.end });
  });
  return out;
}

/** Default matching: case/punctuation/whitespace insensitive consecutive matching, returns all (non-overlapping) hits. */
function contiguousMatches(view: SearchWord[], query: string, limit: number): MatchPos[] {
  const q = normalize(query);
  if (!q) return [];
  let joined = '';
  const charPos: number[] = [];
  view.forEach((w, pos) => {
    if (!w.norm) return;
    if (joined) { joined += ' '; charPos.push(-1); }
    for (const ch of w.norm) { joined += ch; charPos.push(pos); }
  });
  const out: MatchPos[] = [];
  let idx = joined.indexOf(q);
  while (idx >= 0 && out.length < limit) {
    const s = charPos[idx];
    const e = charPos[idx + q.length - 1];
    if (s !== undefined && e !== undefined && s >= 0 && e >= 0) out.push({ from: s, to: e });
    idx = joined.indexOf(q, idx + q.length);
  }
  return out;
}

/** fuzzy:query cuts tokens according to blanks, sequential sliding window matching on the word sequence, and tolerates ≤FUZZY_MAX_SKIP filler words between tokens. */
function fuzzyMatches(view: SearchWord[], query: string, limit: number): MatchPos[] {
  const tokens = normalize(query).split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const matchTok = (w: SearchWord, tok: string): boolean =>
    !!w.norm && (w.norm === tok || (tok.length > 1 && (w.norm.includes(tok) || tok.includes(w.norm))));
  const out: MatchPos[] = [];
  let pos = 0;
  while (pos < view.length && out.length < limit) {
    if (!matchTok(view[pos]!, tokens[0]!)) { pos += 1; continue; }
    let last = pos;
    let ok = true;
    for (let k = 1; k < tokens.length; k++) {
      let found = -1;
      const maxJ = Math.min(view.length - 1, last + 1 + FUZZY_MAX_SKIP);
      for (let j = last + 1; j <= maxJ; j++) {
        if (matchTok(view[j]!, tokens[k]!)) { found = j; break; }
      }
      if (found < 0) { ok = false; break; }
      last = found;
    }
    if (ok) { out.push({ from: pos, to: last }); pos = last + 1; }
    else pos += 1;
  }
  return out;
}

// ── find_transcript executor ──

const round2 = (n: number): number => Math.round(n * 100) / 100;

interface FindOpts { query: string; fuzzy: boolean; includeWords: boolean; limit: number }

function parseFindOpts(args: Args): FindOpts | { error: string } {
  const query = String(args.query ?? '').trim();
  if (!query) return { error: 'query is required' };
  const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_LIMIT;
  return {
    query,
    fuzzy: args.fuzzy === true,
    includeWords: args.includeWordTimestamps === true,
    limit: Math.max(1, Math.min(rawLimit, MAX_LIMIT)),
  };
}

/** timeline mode one hit (frame coordinate + optional Words block). Every word of the view has a place. */
function timelineMatchRow(state: TimelineState, it: TimelineItem, view: SearchWord[], m: MatchPos, opts: FindOpts, mapper: ReturnType<typeof makeWordFrameMapper>) {
  const span = view.slice(m.from, m.to + 1);
  const first = span[0]!;
  const last = span[span.length - 1]!;
  const fps = state.fps;
  return {
    itemId: it.id,
    track: trackAlias(state, it.track),
    text: span.map((w) => w.text).join(' '),
    wordStart: first.gi,
    wordCount: last.gi - first.gi + 1,
    fromFrame: mapper(first.gi)!.fromFrame,
    toFrame: mapper(last.gi)!.toFrame,
    ...(opts.includeWords ? {
      words: span.map((w) => {
        const { fromFrame, toFrame } = mapper(w.gi)!;
        return { text: w.text, fromFrame, toFrame, startSeconds: round2(fromFrame / fps), endSeconds: round2(toFrame / fps) };
      }),
    } : {}),
  };
}

/** Asset mode: Check the RAW transcription of the asset (ignoring clipping), and return the second coordinates in the source + the timeline placement position. */
function findInAsset(assetQ: string, opts: FindOpts, ctx: AgentContext): unknown {
  const state = ctx.getState();
  const assets = ctx.getDoc().assets ?? state.assets ?? [];
  const exact = assets.filter((a) => a.id === assetQ);
  const cands = exact.length ? exact : assets.filter((a) => a.id.startsWith(assetQ));
  if (!cands.length) return { error: `no asset matching "${assetQ}" — pass an asset id or prefix from the media pool` };
  if (cands.length > 1) return { error: `asset prefix "${assetQ}" is ambiguous (${cands.map((a) => a.id.slice(0, 12)).join(', ')})` };
  const asset = cands[0]!;
  if (asset.transcriptStale) {
    return { error: `asset "${asset.name}" transcript is stale after source replacement; transcribe it again` };
  }
  if (!hasOperationalTranscript(asset)) return { error: `asset "${asset.name}" has no transcript` };

  const view = searchView(asset.transcript); // RAW:asset mode ignores clipping
  const found = (opts.fuzzy ? fuzzyMatches : contiguousMatches)(view, opts.query, opts.limit);
  const matches = found.map((m) => {
    const span = view.slice(m.from, m.to + 1);
    const first = span[0]!;
    const last = span[span.length - 1]!;
    return {
      text: span.map((w) => w.text).join(' '),
      wordStart: first.gi,
      wordCount: last.gi - first.gi + 1,
      startSeconds: round2(first.start / 1000),
      endSeconds: round2(last.end / 1000),
      ...(opts.includeWords ? { words: span.map((w) => ({ text: w.text, startSeconds: round2(w.start / 1000), endSeconds: round2(w.end / 1000) })) } : {}),
    };
  });
  const placements = state.items
    .filter((it) => it.src === asset.src)
    .map((it) => ({ itemId: it.id, track: trackAlias(state, it.track) }));
  return matches.length
    ? { found: true, query: opts.query, mode: 'asset', asset: { id: asset.id, name: asset.name }, matchCount: matches.length, matches, placements }
    : { found: false, query: opts.query, mode: 'asset', asset: { id: asset.id, name: asset.name } };
}

/** find_transcript main entrance (transcript-tools.ts delegates here). */
export function execFindTranscript(args: Args, ctx: AgentContext): unknown {
  const opts = parseFindOpts(args);
  if ('error' in opts) return opts;

  const assetQ = typeof args.asset === 'string' ? args.asset.trim() : '';
  if (assetQ) return findInAsset(assetQ, opts, ctx);

  const state = ctx.getState();
  let items = state.items.filter((it) => hasOperationalTranscript(it));
  const trackQ = typeof args.track === 'string' ? args.track.trim() : '';
  if (trackQ) {
    const trackId = resolveTrackId(state, trackQ);
    if (!trackId) return { error: `no track "${trackQ}"` };
    items = items.filter((it) => it.track === trackId);
  }
  items = [...items].sort((a, b) => a.startFrame - b.startFrame);
  if (!items.length) {
    return { error: trackQ ? `no transcript on ${trackQ}; call transcribe_track first` : 'no transcribed clip on the timeline; call transcribe_track first' };
  }

  const matches: ReturnType<typeof timelineMatchRow>[] = [];
  for (const it of items) {
    if (matches.length >= opts.limit) break;
    const mapper = makeWordFrameMapper(it, state.fps);
    const view = searchView(it.transcript!, (gi) => mapper(gi) !== null); // without words that are deleted or trimmed off
    const found = (opts.fuzzy ? fuzzyMatches : contiguousMatches)(view, opts.query, opts.limit - matches.length);
    matches.push(...found.map((m) => timelineMatchRow(state, it, view, m, opts, mapper)));
  }
  if (!matches.length) return { found: false, query: opts.query, ...(opts.fuzzy ? { fuzzy: true } : {}) };

  const first = matches[0]!;
  return {
    found: true,
    query: opts.query,
    matchCount: matches.length,
    matches,
    // Old fields (backwards compatible): first hit tiles on top
    itemId: first.itemId,
    wordStart: first.wordStart,
    wordCount: first.wordCount,
    text: first.text,
    fromFrame: first.fromFrame,
    toFrame: first.toFrame,
  };
}
