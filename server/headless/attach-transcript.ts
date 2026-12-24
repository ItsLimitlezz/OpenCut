// The edit step transcribe_track. Recognizing speech is a job that stores the words with the
// asset; this step gives them to the clips, at the revision the caller names.
import type { AgentContext } from '../../src/agent/context.ts';
import type { AgentToolSchema } from '../../src/agent/tool-schema.ts';
import { lockedTrackError } from '../../src/agent/tools/clip-placement.ts';
import { splitItemKeyframes } from '../../src/editor/keyframes.ts';
import { timelineItemAssetId } from '../../src/editor/mediaAssetUsage.ts';
import { sourceWindowForTimelineRange } from '../../src/editor/sourceLimit.ts';
import { resolveTrackId, trackAlias, type MediaAsset, type TimelineItem, type TimelineState } from '../../src/editor/types.ts';
import { editedStreamFrames, mediaWindowKeptIndices } from '../../src/transcript/edit.ts';
import { copyTranscriptIdentity } from '../../src/transcript/identity.ts';
import { hasOperationalTranscript, msToFrame, type TranscriptWord } from '../../src/transcript/types.ts';
import type { JsonObject } from './contract.ts';

export const TRANSCRIBE_TRACK: AgentToolSchema = {
  name: 'transcribe_track',
  description: 'Give clips the words that start_transcription stored with their media, so that they can be read, cut and captioned. '
    + 'It recognizes no speech itself, and it leaves clips that already have words as they are. '
    + 'An audio clip then plays from its first word to its last one, and everything said stays where it is on the timeline. '
    + 'A video clip keeps its length.',
  input_schema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track alias or id. Every audio and video clip on it gets its words. Default A1.' },
      itemIds: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Only these clips, instead of a whole track.' },
    },
    additionalProperties: false,
  },
};

/** Whether media has words that still fit its file. There may be none of them, if nobody speaks. */
export const isTranscribed = ({ transcript, transcriptStale }: MediaAsset) => Boolean(transcript) && !transcriptStale;

const isMedia = ({ kind, src }: TimelineItem) => (kind === 'audio' || kind === 'video') && !!src;

/** The audio and video clips that a step names, in timeline order, or an error for the caller. */
export function mediaClips(state: TimelineState, track: unknown, itemIds?: readonly string[]): TimelineItem[] {
  const trackId = itemIds ? null : resolveTrackId(state, String(track ?? 'A1'));
  if (!itemIds && !trackId) throw new Error(`There is no track "${String(track ?? 'A1')}". read_project shows the tracks.`);
  const clips = itemIds
    ? [...new Set(itemIds)].map((itemId) => {
      const clip = state.items.find(({ id }) => id === itemId);
      if (!clip) throw new Error(`no item ${itemId}`);
      if (!isMedia(clip)) throw new Error(`"${clip.name}" (${itemId}) is no audio or video clip.`);
      return clip;
    })
    : state.items.filter((item) => item.track === trackId && isMedia(item));
  if (!clips.length) throw new Error(`There is no audio or video clip on ${trackAlias(state, trackId!)}.`);
  const locked = clips.map((clip) => lockedTrackError(state, clip.track)).find(Boolean);
  if (locked) throw new Error(locked);
  return clips.toSorted((left, right) => left.startFrame - right.startFrame);
}

/** What belongs to the words that a clip had before. */
const NO_WORD_EDITS = {
  transcriptStale: false,
  deletedWordIdx: [],
  silenceFrames: undefined,
  gapCapsMs: undefined,
  transcriptPlayOrder: undefined,
  cutPadFrames: undefined,
  variants: undefined,
} satisfies Partial<TimelineItem>;

/**
 * The words from one time of the source to another. A word that a cut went through belongs to the
 * side with its larger part, and only that part of it is heard. None overlaps the next one.
 */
function wordsBetween(words: readonly TranscriptWord[], fromMs: number, toMs: number): TranscriptWord[] {
  return words
    .filter(({ start, end }) => (start + end) / 2 >= fromMs && (start + end) / 2 < toMs)
    .map((word, index, all) => {
      const start = Math.max(word.start, fromMs);
      return { ...word, start, end: Math.max(start, Math.min(word.end, toMs, all[index + 1]?.start ?? Infinity)) };
    });
}

/**
 * An audio clip plays its words, no longer its source: from the first one to the last. It starts
 * later by the silence that this leaves out, so nothing that is heard moves.
 */
function audioWithWords(clip: TimelineItem, asset: MediaAsset, fps: number): TimelineItem | null {
  const window = sourceWindowForTimelineRange(clip, 0, clip.durationInFrames);
  const transcript = wordsBetween(asset.transcript!, (window.startFrame / fps) * 1000, (window.endFrame / fps) * 1000);
  if (!transcript.length) return null;
  const silence = Math.max(0, msToFrame(transcript[0]!.start, fps) - Math.round(window.startFrame));
  const durationInFrames = Math.min(editedStreamFrames(transcript, new Set(), fps), clip.durationInFrames - silence);
  // What a fade did to silence that is gone, it must not do to the words now.
  const shorter = (fade: number | undefined, by: number) => fade && Math.max(0, fade - by);
  return {
    ...clip,
    ...NO_WORD_EDITS,
    ...copyTranscriptIdentity(asset),
    transcript,
    // Counts frames of the words from now on.
    srcInFrame: 0,
    startFrame: clip.startFrame + silence,
    durationInFrames,
    fadeInFrames: shorter(clip.fadeInFrames, silence),
    fadeOutFrames: shorter(clip.fadeOutFrames, clip.durationInFrames - silence - durationInFrames),
    ...(clip.keyframes && silence ? { keyframes: splitItemKeyframes(clip.keyframes, silence)[1] } : {}),
  };
}

/** A video goes on playing its source. Which of the words are heard follows from its trim. */
function videoWithWords(clip: TimelineItem, asset: MediaAsset, fps: number): TimelineItem | null {
  return mediaWindowKeptIndices(asset.transcript!, fps, clip).length
    ? { ...clip, ...NO_WORD_EDITS, ...copyTranscriptIdentity(asset) }
    : null;
}

/** Throws an error for the caller. Nothing has changed then. */
export function attachTranscripts(args: JsonObject, { getState, getDoc, commands }: AgentContext): JsonObject {
  const state = getState();
  const { assets } = getDoc();
  const clips = mediaClips(state, args.track, args.itemIds as string[] | undefined);
  const assetOf = (clip: TimelineItem) => assets.find(({ id }) => id === timelineItemAssetId(clip, assets));
  const open = clips.filter((clip) => !hasOperationalTranscript(clip));
  const missing = new Set(open.filter((clip) => {
    const asset = assetOf(clip);
    return !asset || !isTranscribed(asset);
  }).map((clip) => {
    const asset = assetOf(clip);
    return asset ? `"${asset.name}" (asset ${asset.id})` : `the media of "${clip.name}" (${clip.id}), which is not in the media pool`;
  }));
  if (missing.size) {
    throw new Error(`No transcript yet for ${[...missing].join(', ')}. Run start_transcription for it, wait until that job is done, and then use transcribe_track.`);
  }
  const retimed = open.find(({ kind, playbackRate = 1 }) => kind === 'audio' && playbackRate !== 1);
  if (retimed) {
    throw new Error(`"${retimed.name}" (${retimed.id}) plays at speed ${retimed.playbackRate}. An audio clip with words always plays at speed 1: set its speed to 1 first with edit_item.`);
  }

  const skipped = clips.filter((clip) => !open.includes(clip)).map((clip) => ({
    itemId: clip.id,
    reason: 'already-transcribed',
    ...((assetOf(clip)?.transcriptGenerationId ?? clip.transcriptGenerationId) === clip.transcriptGenerationId ? {} : {
      note: 'It has the words of an earlier transcription. To use the new ones, remove the clip and place its asset again.',
    }),
  }));
  const updated = new Map<string, TimelineItem>();
  const attached: JsonObject[] = [];
  for (const clip of open) {
    const next = (clip.kind === 'audio' ? audioWithWords : videoWithWords)(clip, assetOf(clip)!, state.fps);
    if (!next) {
      skipped.push({ itemId: clip.id, reason: 'no-speech' });
      continue;
    }
    updated.set(clip.id, next);
    const { startFrame, durationInFrames } = next;
    attached.push({
      itemId: clip.id,
      name: clip.name,
      words: clip.kind === 'audio' ? next.transcript!.length : mediaWindowKeptIndices(next.transcript!, state.fps, next).length,
      startFrame,
      durationInFrames,
      ...(startFrame !== clip.startFrame || durationInFrames !== clip.durationInFrames
        ? { was: { startFrame: clip.startFrame, durationInFrames: clip.durationInFrames } }
        : {}),
    });
  }
  if (updated.size) commands.applyState({ ...state, items: state.items.map((item) => updated.get(item.id) ?? item) });
  return { ok: true, attached, skipped };
}
