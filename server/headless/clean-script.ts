// The edit step clean_script. The editor's own tool only marks words as removed, which an audio
// clip plays but a video does not, and it leaves a gap behind an audio clip. Nobody looks at the
// timeline here, so this one cuts videos, closes the gaps and says exactly what it did.
import { randomUUID } from 'node:crypto';
import type { AgentContext } from '../../src/agent/context.ts';
import type { AgentToolSchema } from '../../src/agent/tool-schema.ts';
import { cleanActions, cleanSettings, type CleanSettings } from '../../src/agent/tools/clean-script.ts';
import { TRANSCRIPT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/transcript-tools.ts';
import { isTranslationStale } from '../../src/captions/translate.ts';
import { fitItemToDuration } from '../../src/editor/clipFit.ts';
import { applyRippleShifts, linkedItemIds } from '../../src/editor/linkGroups.ts';
import { timelineItemAssetId } from '../../src/editor/mediaAssetUsage.ts';
import { reduce } from '../../src/editor/reduce.ts';
import { planSilenceRemoval } from '../../src/editor/silenceRebuild.ts';
import { sourceFrameAt, sourceFramesToTimelineFrames, sourceWindowForTimelineRange } from '../../src/editor/sourceLimit.ts';
import { captionTrackEntries, type MediaAsset, type TimelineItem, type TimelineState } from '../../src/editor/types.ts';
import {
  gapCapFrames, itemEditOpts, itemWindow, keptSegments, mediaWindowKeptIndices, type KeptSegment,
} from '../../src/transcript/edit.ts';
import { joinTranscriptWords } from '../../src/transcript/phrases.ts';
import { findRetakes } from '../../src/transcript/retakes.ts';
import { hasOperationalTranscript, msToFrame, type TranscriptWord } from '../../src/transcript/types.ts';
import { mediaClips } from './attach-transcript.ts';
import type { JsonObject } from './contract.ts';

const { properties: EDITOR_ARGUMENTS } = TRANSCRIPT_TOOL_SCHEMAS.find(({ name }) => name === 'clean_script')!.input_schema;

export const CLEAN_SCRIPT: AgentToolSchema = {
  name: 'clean_script',
  description: 'Remove filler words, long pauses and chosen words from audio and video clips that have words. '
    + 'A video is really cut, into several clips. Later clips on the same track move up; other tracks stay where they are. '
    + 'By default it removes fillers and leaves pauses alone. silence takes compress:400, restore:500, normalize:500 or range:300-800, in milliseconds. '
    + 'The answer lists every removed word and shortened pause, and under retakes the places where a sentence is started again. Those stay until you name them in removeWords. '
    + 'dryRun=true gives the same answer and changes nothing; its word numbers can be used in the next call. '
    + 'Do this before you correct caption words or add a second language.',
  input_schema: {
    type: 'object',
    properties: {
      ...EDITOR_ARGUMENTS,
      track: { type: 'string', description: 'Track alias or id. Every clip with words on it is cleaned. Default A1, or the clips in removeWords.' },
      itemId: { type: 'string', description: 'Clean only this clip.' },
      removeWords: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            itemId: { type: 'string' },
            from: { type: 'integer', minimum: 0, description: 'Number of the first word to remove.' },
            to: { type: 'integer', minimum: 1, description: 'Number of the first word to keep again.' },
          },
          required: ['itemId', 'from', 'to'],
          additionalProperties: false,
        },
        description: 'Also remove these words, numbered as in read_transcript. With removeFillers=false only these.',
      },
      dryRun: { type: 'boolean', description: 'Only report what would change.' },
    },
    additionalProperties: false,
  },
};

type Clip = TimelineItem & { transcript: TranscriptWord[] };
interface WordRange { readonly itemId: string; readonly from: number; readonly to: number }

/** Frames of the source that a clip plays, in the order in which it plays them. */
function playedSource(clip: TimelineItem, fps: number): Array<Pick<KeptSegment, 'fromFrame' | 'srcStartFrame' | 'srcEndFrame'>> {
  if (clip.kind === 'audio' && hasOperationalTranscript(clip)) {
    return keptSegments(clip.transcript, new Set(clip.deletedWordIdx), fps, clip.startFrame, { ...itemEditOpts(clip), window: itemWindow(clip) });
  }
  const { startFrame, endFrame } = sourceWindowForTimelineRange(clip, 0, clip.durationInFrames);
  return [{ fromFrame: clip.startFrame, srcStartFrame: startFrame, srcEndFrame: endFrame }];
}

/** The numbers of the words that are heard in a clip. */
function heardWords(clip: Clip, fps: number): number[] {
  if (clip.kind !== 'audio') return mediaWindowKeptIndices(clip.transcript, fps, clip);
  const played = playedSource(clip, fps);
  const deleted = new Set(clip.deletedWordIdx);
  const order = clip.transcriptPlayOrder?.length ? clip.transcriptPlayOrder : clip.transcript.map((_, index) => index);
  return order.filter((index) => {
    const start = msToFrame(clip.transcript[index]!.start, fps);
    // A trim may go through a word. It counts where most of it is.
    const middle = Math.max(start, (start + msToFrame(clip.transcript[index]!.end, fps) - 1) / 2);
    return !deleted.has(index) && played.some(({ srcStartFrame, srcEndFrame }) => middle >= srcStartFrame && middle < srcEndFrame);
  });
}

/**
 * A clip as the word edits see it: an audio clip that plays exactly its heard words. What a trim
 * hides counts as removed, so that cleaning cannot bring it back. For a video, the words that were
 * struck and the pauses that were shortened before do not count: it plays them all the same.
 */
function asWords(clip: Clip, heard: readonly number[]): Clip {
  const kept = new Set(heard);
  return {
    ...clip,
    ...(clip.kind === 'audio' ? {} : {
      kind: 'audio', silenceFrames: undefined, gapCapsMs: undefined, transcriptPlayOrder: undefined, cutPadFrames: undefined,
    }),
    srcInFrame: 0,
    deletedWordIdx: clip.transcript.flatMap((_, index) => (kept.has(index) ? [] : [index])),
  };
}

/** The clip with the words and pauses taken out, alone on a timeline so that no neighbour matters. */
function cleaned(state: TimelineState, words: Clip, settings: CleanSettings, named: readonly number[]): Clip {
  const own = { ...settings, silenceFrames: settings.silenceFrames ?? words.silenceFrames };
  const alone: TimelineState = { ...state, items: [words], transitions: undefined, linkGroups: undefined };
  const after = [...(named.length ? [{ type: 'deleteWords' as const, id: words.id, idxs: [...named] }] : []), ...cleanActions(words, own, state.fps)]
    .reduce(reduce, alone);
  return after.items[0] as Clip;
}

/** The pauses between heard words that are not what they were, in milliseconds. */
function changedPauses(before: Clip, after: Clip, fps: number) {
  const deleted = new Set(after.deletedWordIdx);
  const pause = (clip: Clip, index: number) => {
    const raw = msToFrame(clip.transcript[index]!.start, fps) - msToFrame(clip.transcript[index - 1]!.end, fps);
    return Math.round((Math.min(raw, gapCapFrames(itemEditOpts(clip), index, fps) ?? raw) / fps) * 1000);
  };
  return after.transcript.flatMap((_, index) => (
    index && !deleted.has(index) && !deleted.has(index - 1) && pause(before, index) !== pause(after, index)
      ? [{ beforeWord: index, wasMs: pause(before, index), nowMs: pause(after, index) }]
      : []
  ));
}

/** A piece of picture without words that is shorter than this at an end of a video goes with the cut beside it. */
const MIN_END_FRAMES = 6;

/** The parts of a video, in its own frames, that its words no longer cover. */
function videoCuts(video: Clip, heard: readonly number[], after: Clip, fps: number): Array<{ fromFrame: number; toFrame: number }> {
  const window = sourceWindowForTimelineRange(video, 0, video.durationInFrames);
  const deleted = new Set(after.deletedWordIdx);
  // The cut may start a little early but the next word must not: a split gives a word to the side on
  // which it starts. At a speed like 1.1 rounding errors decide that, unless there is room for them.
  const isExact = [video.playbackRate ?? 1, video.srcInFrame ?? 0].every((value) => Number.isInteger(value * 1024));
  const local = (source: number) => {
    const frame = Math.floor(sourceFramesToTimelineFrames(video, source - window.startFrame));
    const isLate = !isExact && sourceFrameAt(video, frame) > source - 1e-6;
    return Math.min(video.durationInFrames, Math.max(0, isLate ? frame - 1 : frame));
  };
  const cuts: Array<{ fromFrame: number; toFrame: number }> = [];
  let reached = msToFrame(video.transcript[heard[0]!]!.start, fps);
  const cutTo = (source: number) => {
    if (source > reached) cuts.push({ fromFrame: local(reached), toFrame: local(source) });
  };
  for (const { srcStartFrame, srcEndFrame } of keptSegments(after.transcript, deleted, fps, 0, itemEditOpts(after))) {
    cutTo(srcStartFrame);
    reached = Math.max(reached, srcEndFrame);
  }
  // A word shorter than a frame is heard in one all the same.
  cutTo(Math.max(...heard.map((index) => {
    const { start, end } = video.transcript[index]!;
    return Math.max(msToFrame(start, fps) + 1, msToFrame(end, fps));
  })));
  const [first, last] = [cuts[0], cuts.at(-1)];
  if (first && deleted.has(heard[0]!) && first.fromFrame < MIN_END_FRAMES) first.fromFrame = 0;
  if (last && deleted.has(heard.at(-1)!) && video.durationInFrames - last.toFrame < MIN_END_FRAMES) last.toFrame = video.durationInFrames;
  return cuts;
}

/** The clip that this one has to stay in step with: it is linked to it, or plays the same recording beside it. */
function inStepWith(state: TimelineState, clip: TimelineItem, assets: readonly MediaAsset[]): TimelineItem | undefined {
  const linked = linkedItemIds(state, [clip.id]).find((id) => id !== clip.id);
  const assetId = timelineItemAssetId(clip, assets);
  const sourceAt = (item: TimelineItem, frame: number) => {
    const part = playedSource(item, state.fps).findLast(({ fromFrame }) => fromFrame <= frame);
    return part && part.srcStartFrame + (frame - part.fromFrame) * (item.kind === 'audio' && hasOperationalTranscript(item) ? 1 : item.playbackRate ?? 1);
  };
  return state.items.find((item) => {
    if (item.id === clip.id) return false;
    if (item.id === linked) return true;
    const from = Math.max(item.startFrame, clip.startFrame);
    const to = Math.min(item.startFrame + item.durationInFrames, clip.startFrame + clip.durationInFrames);
    return assetId !== undefined && from < to && timelineItemAssetId(item, assets) === assetId
      && Math.abs((sourceAt(item, from) ?? Infinity) - (sourceAt(clip, from) ?? Infinity)) <= 2;
  });
}

const label = ({ name, id }: TimelineItem) => `"${name}" (${id})`;

function cutProblem(state: TimelineState, clip: TimelineItem, assets: readonly MediaAsset[]): string | null {
  const other = inStepWith(state, clip, assets);
  if (other) return `${label(clip)} belongs together with ${label(other)} on another track, and cutting only one of them would put them out of step. Remove one of the two first: a video plays its own sound.`;
  return clip.kind === 'video' && clip.zoom ? `${label(clip)} has an animated zoom, which would start again after every cut. Remove the zoom first.` : null;
}

/** Clips that moved up away from what has to stay in step with them. Other tracks stay where they are. */
function outOfStep(before: TimelineState, after: TimelineState, assets: readonly MediaAsset[]): string[] {
  const starts = new Map(after.items.map(({ id, startFrame }) => [id, startFrame]));
  const moved = ({ id, startFrame }: TimelineItem) => (starts.get(id) ?? startFrame) - startFrame;
  return before.items.filter(moved).flatMap((clip) => {
    const other = inStepWith(before, clip, assets);
    return other && moved(other) !== moved(clip)
      ? [`${label(clip)} moved by ${moved(clip)} frames and is out of step with ${label(other)}, which moved by ${moved(other)}.`]
      : [];
  });
}

/** Move the clips after this one on its track. */
function moveLater(state: TimelineState, { id, track, startFrame, durationInFrames }: TimelineItem, by: number): TimelineState {
  const later = state.items.filter((item) => item.track === track && item.startFrame >= startFrame + durationInFrames);
  const moved = by ? applyRippleShifts(state, new Map(later.map((item) => [item.id, by])), new Set([id])) : state;
  if (!moved) throw new Error('The clips after a cut cannot move up, because a clip that has to move with them is on a locked track or has no room. Unlock its track first.');
  return moved;
}

/** Take the cuts out of the timeline. Returns the pieces that are left, in order. */
function applyCuts(state: TimelineState, before: TimelineItem, after: Clip, cuts: ReturnType<typeof videoCuts> | null): { readonly state: TimelineState; readonly pieces: Clip[] } {
  const allRemoved = after.deletedWordIdx!.length >= after.transcript.length;
  if (!cuts && !allRemoved) {
    const moved = moveLater(state, before, after.durationInFrames - before.durationInFrames);
    return { state: { ...moved, items: moved.items.map((item) => (item.id === after.id ? after : item)) }, pieces: [after] };
  }
  const known = new Set(state.items.map(({ id }) => id));
  const plan = planSilenceRemoval(before, cuts ?? [{ fromFrame: 0, toFrame: before.durationInFrames }], randomUUID);
  const next = plan.actions.reduce(reduce, state);
  const pieces = next.items.filter(({ id }) => id === before.id || !known.has(id)).toSorted((left, right) => left.startFrame - right.startFrame);
  // The editor's commands say nothing when they cannot do something.
  if (pieces.reduce((sum, { durationInFrames }) => sum + durationInFrames, 0) !== before.durationInFrames - plan.removedFrames) {
    throw new Error(`"${before.name}" (${before.id}) cannot be cut. A clip that has to move with a later clip on its track is on a locked track or has no room.`);
  }
  return withOldEnds(state, next, before, pieces as Clip[]);
}

/** A cut at an end of a clip takes the piece with its fade and its transition away. What is at that end now gets them. */
function withOldEnds(old: TimelineState, state: TimelineState, { id, fadeInFrames, fadeOutFrames }: TimelineItem, pieces: readonly Clip[]): { readonly state: TimelineState; readonly pieces: Clip[] } {
  const [first, last] = [pieces[0], pieces.at(-1)];
  if (!first || !last) return { state, pieces: [] };
  const ends = pieces.map((piece) => fitItemToDuration({
    ...piece, ...(piece === first ? { fadeInFrames } : {}), ...(piece === last ? { fadeOutFrames } : {}),
  }));
  return {
    state: {
      ...state,
      items: state.items.map((item) => ends.find((piece) => piece.id === item.id) ?? item),
      transitions: old.transitions?.map((transition) => ({
        ...transition,
        incomingItemId: transition.incomingItemId === id ? first.id : transition.incomingItemId,
        outgoingItemId: transition.outgoingItemId === id ? last.id : transition.outgoingItemId,
      })),
    },
    pieces: ends,
  };
}

/** Consecutive numbers as ranges, with what was said. */
function ranges(clip: Clip, indices: readonly number[], reason: (index: number) => string): Array<{ from: number; to: number; text: string; reason: string }> {
  const found: Array<{ from: number; to: number; reason: string }> = [];
  for (const index of indices.toSorted((left, right) => left - right)) {
    const last = found.at(-1);
    if (last?.to === index && last.reason === reason(index)) last.to = index + 1;
    else found.push({ from: index, to: index + 1, reason: reason(index) });
  }
  return found.map((range) => ({ ...range, text: joinTranscriptWords(clip.transcript.slice(range.from, range.to)) }));
}

interface PlacedWord { readonly itemId: string; readonly index: number; readonly text: string }

/** Where sentences are started again, with the earlier take as an argument for removeWords. */
function retakesIn(words: readonly PlacedWord[]): JsonObject[] {
  return findRetakes(words.map(({ text }) => text)).map(({ from, to, repeated }) => {
    const removeWords: Array<{ itemId: string; from: number; to: number }> = [];
    for (const { itemId, index } of words.slice(from, to)) {
      const last = removeWords.at(-1);
      if (last?.itemId === itemId && index >= last.from) last.to = index + 1;
      else removeWords.push({ itemId, from: index, to: index + 1 });
    }
    return {
      text: joinTranscriptWords(words.slice(from, to)),
      saidAgain: joinTranscriptWords(words.slice(to, to + repeated)),
      removeWords,
    };
  });
}

/** The words to remove in each clip, checked. */
function namedWords(clips: readonly TimelineItem[], removeWords: readonly WordRange[]): Map<string, number[]> {
  const named = new Map<string, number[]>();
  for (const { itemId, from, to } of removeWords) {
    const clip = clips.find(({ id }) => id === itemId);
    if (!clip) throw new Error(`removeWords names clip ${itemId}, which is not among the clips to clean.`);
    if (from >= to || to > clip.transcript!.length) {
      throw new Error(`removeWords ${from} to ${to} is no range of words in clip ${itemId}, which has words 0 to ${clip.transcript!.length - 1}. "to" is the first word to keep again.`);
    }
    named.set(itemId, [...(named.get(itemId) ?? []), ...Array.from({ length: to - from }, (_, index) => from + index)]);
  }
  return named;
}

/** Throws an error for the caller. Nothing has changed then. */
export function cleanScript(args: JsonObject, { getState, getDoc, commands }: AgentContext): JsonObject {
  const original = getState();
  const { assets } = getDoc();
  const { fps } = original;
  const settings = cleanSettings(args, fps);
  const removeWords = (args.removeWords ?? []) as WordRange[];
  const chosen = args.itemId !== undefined
    ? [String(args.itemId)]
    : args.track === undefined && removeWords.length ? removeWords.map(({ itemId }) => itemId) : undefined;
  const selected = mediaClips(original, args.track, chosen);
  const clips = selected.filter((clip): clip is Clip => hasOperationalTranscript(clip));
  const silent = selected.filter((clip) => !hasOperationalTranscript(clip));
  if (!clips.length || (chosen && silent.length)) {
    throw new Error(`"${silent[0]!.name}" (${silent[0]!.id}) has no words yet. Give it some with transcribe_track first.`);
  }
  const named = namedWords(clips, removeWords);

  let state = original;
  const reports: JsonObject[] = [];
  const remaining: PlacedWord[] = [];
  const ownIds = new Set<string>();
  for (const { id } of clips) {
    // An earlier clip may have moved it.
    const clip = state.items.find((item) => item.id === id) as Clip;
    const heard = heardWords(clip, fps);
    const words = heard.length ? asWords(clip, heard) : clip;
    const after = heard.length ? cleaned(state, words, settings, named.get(id) ?? []) : clip;
    const struck = new Set(after.deletedWordIdx);
    const removed = heard.length ? heard.filter((index) => struck.has(index)) : [];
    // A video cannot be cut by less than two frames.
    const pauses = (heard.length ? changedPauses(words, after, fps) : [])
      .filter(({ wasMs, nowMs }) => clip.kind === 'audio' || sourceFramesToTimelineFrames(clip, msToFrame(wasMs - nowMs, fps)) >= 2);
    const ignored = (named.get(id) ?? []).filter((index) => !heard.includes(index));
    let pieces: Clip[] = [clip];
    if (removed.length || pauses.length || (clip.kind === 'audio' && after.cutPadFrames !== clip.cutPadFrames)) {
      // As it was: an earlier cut may already have moved this clip away from the one beside it.
      const problem = cutProblem(original, original.items.find((item) => item.id === id)!, assets);
      if (problem) throw new Error(problem);
      const cuts = clip.kind === 'video' ? videoCuts(clip, heard, after, fps) : null;
      ({ state, pieces } = applyCuts(state, clip, after, cuts));
    }
    for (const piece of pieces) ownIds.add(piece.id);
    // A piece of a video has the same word objects as the clip, numbered anew.
    const places = new Map(pieces.flatMap((piece) => heardWords(piece, fps).map((index) => [piece.transcript[index]!, { itemId: piece.id, index }] as const)));
    for (const index of clip.transcriptPlayOrder?.length ? [] : heard) {
      const word = clip.transcript[index]!;
      const place = args.dryRun ? { itemId: id, index } : places.get(word);
      if (!struck.has(index) && place) remaining.push({ ...place, text: word.text });
    }
    const chosenWords = new Set(named.get(id));
    const reason = (index: number) => (chosenWords.has(index) ? 'removeWords' : 'filler');
    const notCut = removed.filter((index) => places.has(clip.transcript[index]!));
    reports.push({
      itemId: id,
      name: clip.name,
      removedWords: ranges(clip, removed.filter((index) => !notCut.includes(index)), reason),
      pauses,
      removedFrames: clip.durationInFrames - pieces.reduce((sum, { durationInFrames }) => sum + durationInFrames, 0),
      ...(notCut.length ? { notCut: ranges(clip, notCut, () => 'too short to cut, or spoken together with a word that stays') } : {}),
      ...(ignored.length ? { alreadyGone: ranges(clip, ignored, () => 'not heard in this clip') } : {}),
      // The new clips get their ids when they are really made.
      ...(args.dryRun ? { pieces: pieces.length } : { pieces: pieces.map((piece) => piece.id) }),
    });
  }

  const starts = new Map(original.items.map(({ id, startFrame }) => [id, startFrame]));
  const staleBefore = new Set(captionTrackEntries(original).filter(({ captions }) => captions && isTranslationStale(captions, original.items, fps)).map(({ id }) => id));
  const stale = captionTrackEntries(state).some(({ id, captions }) => captions && !staleBefore.has(id) && isTranslationStale(captions, state.items, fps));
  const warnings = [
    ...outOfStep(original, state, assets),
    ...(stale ? ['The second language of the captions no longer fits their times. Send its lines again with edit_captions action=bilingual.'] : []),
  ];
  if (!args.dryRun && state !== original) {
    commands.applyState(state);
    const places = ({ items }: TimelineState) => JSON.stringify(items.map(({ id, startFrame, durationInFrames }) => [id, startFrame, durationInFrames]));
    if (places(getState()) !== places(state)) {
      throw new Error('The clips that have to move with these cuts have no room on their track.');
    }
  }
  return {
    ok: true,
    dryRun: args.dryRun === true,
    clips: reports.map(({ pieces, ...report }) => ({
      ...report,
      pieces: Array.isArray(pieces)
        ? pieces.map((id) => {
          const { startFrame, durationInFrames } = state.items.find((item) => item.id === id)!;
          return { itemId: id, startFrame, durationInFrames };
        })
        : pieces,
    })),
    moved: state.items
      .filter(({ id, startFrame }) => !ownIds.has(id) && starts.has(id) && starts.get(id) !== startFrame)
      .map(({ id, startFrame }) => ({ itemId: id, startFrame })),
    retakes: retakesIn(remaining),
    ...(silent.length ? { withoutWords: silent.map(({ id }) => id) } : {}),
    ...(warnings.length ? { warning: warnings.join(' ') } : {}),
  };
}
