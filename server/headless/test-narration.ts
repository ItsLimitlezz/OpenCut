// A narrated project for the verifies of transcript edits, and what one hears in it.
import { createTestProject, contextFor, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { resolveCaptionWords } from '../../src/captions/resolve.ts';
import type { MediaAsset, ProjectDoc, Timeline, TimelineItem } from '../../src/editor/types.ts';
import { itemEditOpts, itemWindow, keptSegments } from '../../src/transcript/edit.ts';
import { hasOperationalTranscript, type TranscriptWord } from '../../src/transcript/types.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import type { JsonObject, Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { OPERATIONS } from './registry.ts';

export const FPS = 30;
const dispatcher = createDispatcher(OPERATIONS);

/** Words from "text start-end", in frames. */
export const spoken = (script: string): TranscriptWord[] => script.trim().split(/\s*,\s*/).map((entry, index) => {
  const [text, start, end] = entry.split(/ |-/) as [string, string, string];
  return { id: `w${index}`, text, start: (Number(start) / FPS) * 1000, end: (Number(end) / FPS) * 1000 };
});

/** `film` and `voice` are one recording of 300 frames, as a video and as a sound. */
export function recording(transcript: TranscriptWord[] | undefined, kind: 'video' | 'audio', id = kind === 'video' ? 'film' : 'voice'): MediaAsset {
  return {
    id, kind, name: `${id}.${kind === 'video' ? 'mp4' : 'wav'}`, src: `/media/uploads/${id}`, durationInFrames: 300,
    ...(transcript ? { transcript, transcriptGenerationId: `generation-${id}` } : {}),
  } as MediaAsset;
}

export const clipOf = (asset: MediaAsset, fields: Partial<TimelineItem>): TimelineItem => ({
  id: asset.id, kind: asset.kind, name: asset.name, src: asset.src, sourceAssetId: asset.id,
  track: asset.kind === 'video' ? 'track_v1' : 'track_a1', startFrame: 0, durationInFrames: 300, ...fields,
} as TimelineItem);

const TRACKS: Partial<Timeline> = {
  trackOrder: ['track_v2', 'track_v1', 'track_a1', 'track_a2'],
  tracks: { track_v2: { kind: 'video' }, track_v1: { kind: 'video' }, track_a1: { kind: 'audio' }, track_a2: { kind: 'audio' } },
};

export async function narrated(assets: MediaAsset[], items: TimelineItem[], fields: Partial<Timeline> = {}) {
  const { id } = await createTestProject('Narrated', 0);
  const doc = (await getStoredEntry(`project:${id}`)).value as ProjectDoc;
  assert.equal(doc.timelines[0]!.fps, FPS);
  await setStoredEntry(`project:${id}`, { ...doc, assets, timelines: [{ ...doc.timelines[0]!, ...TRACKS, items, ...fields }] });
  const stored = async () => (await loadOfflineStoredProject(id))!;
  const timeline = async () => (await stored()).doc.timelines[0]!;
  const call = (name: string, args: JsonObject = {}, scope: Scope = 'edit') => (
    dispatcher.dispatch(name, { projectId: id, ...args }, contextFor(principal([scope])))
  );
  const apply = async (tool: string, args: JsonObject) => (
    call('apply_edit', { expectedRevision: (await stored()).revision, edits: [{ tool, args }] })
  );
  return {
    id, stored, timeline, call,
    async items() { return (await timeline()).items.toSorted((left, right) => left.startFrame - right.startFrame); },
    /** The answer of one tool, with whether the project changed. */
    async edit(tool: string, args: JsonObject = {}): Promise<Record<string, any>> {
      const { changed, results } = await apply(tool, args) as { changed: boolean; results: Array<{ result: object }> };
      return { ...results[0]!.result, changed };
    },
    async inspect(tool: string, args: JsonObject = {}): Promise<Record<string, any>> {
      return (await call('inspect', { tool, args }, 'read')).result as Record<string, any>;
    },
    async rejected(tool: string, args: JsonObject, message: RegExp) {
      const before = await stored();
      await refused(apply(tool, args), 'edit_rejected', message);
      assert.deepEqual(await stored(), before);
    },
    /** What captions of every clip show: each word with the frame in which it starts. */
    async captions(): Promise<string> {
      const { items: clips } = await timeline();
      return resolveCaptionWords({ enabled: true, template: 'plain', pacing: 'phrase', sourceMode: 'timeline' }, clips, FPS)
        .map(({ text, start }) => `${text}@${Math.round((start / 1000) * FPS)}`).join(' ');
    },
  };
}

/** The frame of the recording that is heard in each frame of the timeline, as the renderer plays it. */
export function heardFrames(clip: TimelineItem): Array<readonly [frame: number, source: number]> {
  const parts = clip.kind === 'audio' && hasOperationalTranscript(clip)
    ? keptSegments(clip.transcript, new Set(clip.deletedWordIdx), FPS, clip.startFrame, { ...itemEditOpts(clip), window: itemWindow(clip) })
    : [{ fromFrame: clip.startFrame, srcStartFrame: clip.srcInFrame ?? 0, durFrames: clip.durationInFrames }];
  const rate = clip.kind === 'audio' && hasOperationalTranscript(clip) ? 1 : clip.playbackRate ?? 1;
  return parts.flatMap(({ fromFrame, srcStartFrame, durFrames }) => (
    Array.from({ length: durFrames }, (_, index) => [fromFrame + index, srcStartFrame + index * rate] as const)
  ));
}
