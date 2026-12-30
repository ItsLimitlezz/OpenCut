// Brings finished recordings into the project, and offers the ones that did not get there.
import type { PlayerRef } from '@remotion/player';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { EditorCommands } from '../editor/store';
import type { MediaAsset, ProjectDoc } from '../editor/types';
import { mayChangeProject } from '../hosted/activeSession';
import { t } from '../i18n/locale';
import { tMessage } from '../i18n/message';
import { showAppToast } from '../ui/appToast';
import { placeTake, type RecordedClip } from './placeTake';
import { openPlace } from './recorder';
import { holdTake, keepTake, listLeftTakes, readPart, removeTake, type Take, type TakePart } from './takes';
import { recordedLength, withDuration } from './webmDuration';

/** What recordings need from the open project. */
export interface RecordingTarget {
  readonly projectId: string;
  readonly commands: EditorCommands;
  readonly docRef: { readonly current: ProjectDoc };
  readonly playerRef: RefObject<PlayerRef | null>;
  readonly getPlayhead: () => number;
  readonly importToPool: (file: File, onProgress?: (ratio: number) => void) => Promise<MediaAsset>;
  /** Saves what the editor shows. False if that did not work. */
  readonly save: () => Promise<boolean>;
}

export interface WaitingTake {
  readonly take: Take;
  /** `left`: an earlier window closed before the project had it. */
  readonly status: 'left' | 'adding' | 'failed';
  readonly progress: number;
  readonly problem?: string;
}

const NAMES: Record<TakePart['role'], () => string> = {
  screen: () => t('屏幕录制'), camera: () => t('摄像头录制'), voice: () => t('旁白'),
};
const EXTENSIONS: ReadonlyArray<[RegExp, string]> = [
  [/^audio\/mp4/, 'm4a'], [/^audio\/ogg/, 'ogg'], [/^audio/, 'weba'], [/mp4/, 'mp4'],
];

export function partName({ role, type }: Pick<TakePart, 'role' | 'type'>, startedAt: number): string {
  const at = new Date(startedAt);
  const two = (value: number) => String(value).padStart(2, '0');
  const day = [at.getFullYear(), two(at.getMonth() + 1), two(at.getDate())].join('-');
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join('.');
  return `${NAMES[role]()} ${day} ${time}.${EXTENSIONS.find(([pattern]) => pattern.test(type))?.[1] ?? 'webm'}`;
}

/** The time runs from the moment when the last part began. The others have this much more at their beginning. */
const earlier = ({ parts }: Take, { delay }: TakePart): number => Math.max(...parts.map((part) => part.delay)) - delay;

/**
 * When every part ends. They stopped at one moment, but a busy computer goes on for a while after "pause" and
 * leaves out the last pictures, so each file tells another time.
 */
async function endOf(take: Take): Promise<number> {
  const ends = take.parts.map(async (part) => (await recordedLength(await readPart(take.id, part)) ?? 0) - earlier(take, part));
  return Math.max(take.length ?? 0, ...await Promise.all(ends));
}

/** The finished file, or null if the recording ended before anything was written. */
async function partFile(take: Take, part: TakePart, end: number): Promise<File | null> {
  const blob = await withDuration(await readPart(take.id, part), end + earlier(take, part));
  if (!blob.size) return null;
  const type = part.type.split(';')[0]!;
  return new File([blob], partName(part, take.startedAt), { type, lastModified: take.startedAt });
}

async function saveToComputer(take: Take): Promise<void> {
  const end = await endOf(take);
  for (const part of take.parts) {
    const file = await partFile(take, part, end);
    if (!file) continue;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }
}

/** Tells the editor that is open now that another one left a recording behind. */
const LEFT_BEHIND = 'cc-recording-left';
const later = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The media of a part, once the project has it. An upload that was cut off leaves an address of the old window. */
const assetOf = ({ assets }: ProjectDoc, { assetId }: TakePart): MediaAsset | undefined => (
  assetId ? assets.find(({ id, src }) => id === assetId && !src.startsWith('blob:')) : undefined);

/** Whether all of it is in a timeline. Then only the news of that did not reach the store of recordings. */
const isPlaced = (doc: ProjectDoc, { parts }: Take): boolean => parts.every((part) => {
  const src = assetOf(doc, part)?.src;
  return src !== undefined && doc.timelines.some(({ items }) => items.some((item) => item.src === src));
});

/** Imports every part. What is already in the project from an earlier try is not imported again. */
async function importTake(first: Take, target: RecordingTarget, onStep: (take: Take, progress: number) => void): Promise<RecordedClip[]> {
  const clips: RecordedClip[] = [];
  const end = await endOf(first);
  let take = first;
  for (const [index, part] of first.parts.entries()) {
    const known = assetOf(target.docRef.current, part);
    const file = known ? null : await partFile(take, part, end);
    if (!known && !file) continue;
    const asset = known ?? await target.importToPool(file!, (ratio) => onStep(take, (index + ratio) / first.parts.length));
    take = { ...take, parts: take.parts.map((one) => (one.role === part.role ? { ...one, assetId: asset.id } : one)) };
    await keepTake(take);
    onStep(take, (index + 1) / first.parts.length);
    clips.push({ role: part.role, asset, delay: part.delay });
  }
  return clips;
}

/** Puts the clips where they belong, and resolves to true once that is saved. */
async function place(take: Take, clips: readonly RecordedClip[], { commands, docRef, projectId, save }: RecordingTarget): Promise<boolean> {
  const doc = docRef.current;
  const hasPlace = take.projectId === projectId && take.timelineId === doc.activeTimelineId;
  if (hasPlace) commands.batch(placeTake(doc, clips, take.startFrame), 'Add recording');
  else showAppToast(t('录制内容已添加到素材库。'));
  // The editor shows a change a moment after it is told, and only what it shows can be saved.
  const isShown = () => clips.every(({ asset: { id, src } }) => (
    docRef.current.assets.some((asset) => asset.id === id && asset.src === src)
    && (!hasPlace || docRef.current.timelines.some(({ items }) => items.some((item) => item.src === src)))));
  for (let tries = 0; tries < 100 && !isShown(); tries += 1) await later(50);
  await later(50);
  return isShown() && save();
}

export function useRecording(target: RecordingTarget) {
  const live = useRef(target);
  useEffect(() => { live.current = target; });
  const [waiting, setWaiting] = useState<readonly WaitingTake[]>([]);
  const held = useRef(new Map<string, () => void>());
  /** On their way into the project. That goes on for a moment after the editor closes. */
  const adding = useRef(new Set<string>());
  const show = useCallback((next: WaitingTake) => setWaiting((now) => (
    now.some(({ take }) => take.id === next.take.id)
      ? now.map((one) => (one.take.id === next.take.id ? next : one)) : [...now, next])), []);
  const letGo = useCallback((id: string) => {
    held.current.get(id)?.();
    held.current.delete(id);
  }, []);
  const hide = useCallback((id: string) => setWaiting((now) => now.filter(({ take }) => take.id !== id)), []);
  const drop = useCallback(async (id: string) => {
    await removeTake(id);
    letGo(id);
    hide(id);
  }, [hide, letGo]);
  /** Another one each time a project opens or closes. */
  const visit = useRef({});

  const add = useCallback(async (first: Take) => {
    const started = visit.current;
    const isOpen = () => visit.current === started;
    let take = first;
    const step = (next: Take, progress: number) => { take = next; show({ take, status: 'adding', progress }); };
    step(first, 0);
    adding.current.add(first.id);
    try {
      if (!mayChangeProject()) throw new Error(t('你现在只能查看此工程，因此无法添加素材。'));
      const clips = await importTake(first, live.current, step);
      // A closed editor takes nothing more. The recording stays, and the next one offers it.
      if (!isOpen()) return;
      if (!clips.length) showAppToast(t('这段录制没有内容。'), { error: true });
      const isSafe = !clips.length || await place(take, clips, live.current);
      // What is in the timeline but not saved may still get lost there. Then the next visit offers it.
      if (isSafe) await drop(take.id);
      else hide(take.id);
    } catch (error) {
      show({ take, status: 'failed', progress: 0, problem: error instanceof Error ? tMessage(error.message) : String(error) });
    } finally {
      adding.current.delete(first.id);
      if (!isOpen()) {
        letGo(first.id);
        // The browser needs a moment to give the lock away.
        setTimeout(() => window.dispatchEvent(new Event(LEFT_BEHIND)), 200);
      }
    }
  }, [drop, hide, letGo, show]);

  const { projectId } = target;
  useEffect(() => {
    const holds = held.current;
    visit.current = {};
    const close = openPlace({
      projectId,
      timelineId: () => live.current.docRef.current.activeTimelineId,
      playhead: () => live.current.getPlayhead(),
      pausePlayback: () => live.current.playerRef.current?.pause(),
      receive: (take, free) => { holds.set(take.id, free); void add(take); },
    });
    const look = async () => {
      for (const take of await listLeftTakes()) {
        if (isPlaced(live.current.docRef.current, take)) await drop(take.id);
        else show({ take, status: 'left', progress: 0 });
      }
    };
    void look();
    window.addEventListener(LEFT_BEHIND, look);
    return () => {
      window.removeEventListener(LEFT_BEHIND, look);
      visit.current = {};
      close();
      for (const id of holds.keys()) if (!adding.current.has(id)) letGo(id);
    };
  }, [projectId, add, drop, letGo, show]);

  const addAgain = useCallback((take: Take) => {
    if (!held.current.has(take.id)) held.current.set(take.id, holdTake(take.id));
    void add(take);
  }, [add]);
  return { waiting, addAgain, drop, save: saveToComputer };
}
