// The one recording of this window. It is kept outside the editor's components, which come and go with the
// layout: the toolbar starts it, the bar at the edge of the screen controls it.
import { useSyncExternalStore } from 'react';
import { showAppToast } from '../ui/appToast';
import { t } from '../i18n/locale';
import {
  openCamera, openMicrophone, openScreen, SourceError, stopSources, stopStream, type SourceName, type Sources,
} from './devices';
import { startSession, type Session } from './session';
import { saveSettings, type RecordSettings } from './settings';
import { holdTake, keepChunk, keepTake, removeTake, type Take } from './takes';

export type RecorderPhase = 'idle' | 'opening' | 'counting' | 'recording' | 'paused' | 'finishing';

export interface RecorderState {
  readonly phase: RecorderPhase;
  /** Seconds until it begins. */
  readonly countdown: number;
  readonly settings: RecordSettings | null;
  /** The window with the choices is open. */
  readonly isChoosing: boolean;
  /** Why it did not begin. */
  readonly problem: { readonly source: SourceName | null; readonly text: string } | null;
}

/** The place in the project that a recording is for. */
export interface RecordingPlace {
  readonly projectId: string;
  readonly timelineId: () => string;
  readonly playhead: () => number;
  /** A picture is recorded without the preview running beside it. */
  readonly pausePlayback: () => void;
  /** Gets every finished recording, and lets go of it once the project has it. */
  readonly receive: (take: Take, letGo: () => void) => void;
}

const COUNTDOWN_SECONDS = 3;
const IDLE: RecorderState = { phase: 'idle', countdown: 0, settings: null, isChoosing: false, problem: null };

let state = IDLE;
let place: RecordingPlace | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<RecorderState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const getRecorder = (): RecorderState => state;
export const useRecorder = (): RecorderState => useSyncExternalStore(subscribe, getRecorder);

interface Running {
  readonly sources: Sources;
  readonly session: Session;
  readonly take: Take;
  readonly written: Set<Promise<void>>;
  readonly letGo: () => void;
  readonly place: RecordingPlace;
}
let running: Running | null = null;
/** Sources that are open while it counts down. */
let waiting: Sources | null = null;

export const chooseRecording = (): void => { if (state.phase === 'idle') set({ isChoosing: true, problem: null }); };
export const closeChoice = (): void => set({ isChoosing: false, problem: null });

/** For the level of the voice and the time in the bar. */
export const elapsed = (): number => running?.session.elapsed() ?? 0;
export const runningSources = (): Sources => running?.sources ?? waiting ?? {};
export const isRecordingWith = (stream: MediaStream): boolean => Object.values(runningSources()).includes(stream);

const beforeLeaving = (event: BeforeUnloadEvent) => { event.preventDefault(); };

/** The editor of a project that takes recordings. Closing it ends the one that runs and keeps it for later. */
export function openPlace(next: RecordingPlace): () => void {
  place = next;
  return () => {
    if (place === next) place = null;
    closeChoice();
    if (state.phase === 'counting') cancelCountdown();
    else void finishRecording();
  };
}

async function openSources(settings: RecordSettings, open: Sources): Promise<Sources> {
  const sources: { -readonly [Name in SourceName]?: MediaStream } = {};
  try {
    // The screen goes first: browsers only ask for it right after a click.
    if (settings.screen) sources.screen = await openScreen(settings);
    if (settings.camera) sources.camera = open.camera ?? await openCamera(settings.cameraId);
    if (settings.microphone) sources.microphone = open.microphone ?? await openMicrophone(settings.microphoneId);
    return sources;
  } catch (error) {
    // The window with the choices goes on showing its own.
    for (const name of ['screen', 'camera', 'microphone'] as const) if (sources[name] !== open[name]) stopStream(sources[name]);
    throw error;
  }
}

/** Resolves to false if the person stopped it. */
async function countDown(sources: Sources): Promise<boolean> {
  for (let left = COUNTDOWN_SECONDS; left > 0; left -= 1) {
    set({ phase: 'counting', countdown: left });
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
    if (waiting !== sources) return false;
  }
  return true;
}

export function cancelCountdown(): void {
  if (state.phase !== 'counting') return;
  stopSources(waiting ?? {});
  waiting = null;
  set({ phase: 'idle', countdown: 0 });
}

function report(error: unknown): void {
  const isCancelled = error instanceof SourceError && error.isCancelled;
  const text = error instanceof SourceError ? error.message : t('无法开始录制：{error}', { error: error instanceof Error ? error.message : String(error) });
  const problem = isCancelled ? null : { source: error instanceof SourceError ? error.source : null, text };
  set({ phase: 'idle', countdown: 0, problem });
  if (problem && !state.isChoosing) showAppToast(text, { error: true });
}

async function begin(settings: RecordSettings, target: RecordingPlace, sources: Sources): Promise<void> {
  const id = crypto.randomUUID();
  const written = new Set<Promise<void>>();
  const letGo = holdTake(id);
  if (settings.screen || settings.camera) target.pausePlayback();
  const startFrame = target.playhead();
  try {
    const session = await startSession(sources, (role, index, data) => {
      const writing = keepChunk(id, role, index, data).finally(() => written.delete(writing));
      written.add(writing);
    }, () => void finishRecording());
    const take: Take = {
      id, projectId: target.projectId, timelineId: target.timelineId(), startFrame, startedAt: Date.now(), parts: session.parts,
    };
    void keepTake(take);
    running = { sources, session, take, written, letGo, place: target };
    if (settings.screen && settings.computerSound && !sources.screen?.getAudioTracks().length) {
      showAppToast(t('没有录到电脑的声音。请在选择共享内容的窗口中打开音频共享；并非所有浏览器都支持。'), { error: true });
    }
  } catch (error) {
    letGo();
    throw error;
  }
}

/** Call it from a click. `open` are sources that the window with the choices shows already. */
export async function startRecording(settings: RecordSettings, open: Sources = {}): Promise<void> {
  const target = place;
  if (!target || state.phase !== 'idle') return;
  saveSettings(settings);
  set({ phase: 'opening', settings, problem: null });
  let sources: Sources = {};
  try {
    sources = await openSources(settings, open);
    waiting = sources;
    set({ isChoosing: false });
    if (settings.countdown && !await countDown(sources)) return;
    set({ phase: 'opening', countdown: 0 });
    await begin(settings, target, sources);
    waiting = null;
    window.addEventListener('beforeunload', beforeLeaving);
    set({ phase: 'recording' });
    // The editor closed, or the sharing ended, while the files were being opened.
    const isOver = place !== target || sources.screen?.getVideoTracks().some((track) => track.readyState === 'ended');
    if (isOver) await finishRecording();
  } catch (error) {
    waiting = null;
    stopSources(sources);
    report(error);
  }
}

export function pauseRecording(): void {
  if (state.phase !== 'recording') return;
  running?.session.pause();
  set({ phase: 'paused' });
}

export function resumeRecording(): void {
  if (state.phase !== 'paused') return;
  running?.session.resume();
  set({ phase: 'recording' });
}

async function end(): Promise<Running | null> {
  const ending = running;
  if (!ending || (state.phase !== 'recording' && state.phase !== 'paused')) return null;
  set({ phase: 'finishing' });
  await ending.session.stop();
  stopSources(ending.sources);
  await Promise.all(ending.written);
  const take = { ...ending.take, length: Math.round(ending.session.elapsed()) };
  await keepTake(take);
  running = null;
  window.removeEventListener('beforeunload', beforeLeaving);
  return { ...ending, take };
}

export async function finishRecording(): Promise<void> {
  const ended = await end();
  if (!ended) return;
  set({ phase: 'idle' });
  if (place === ended.place) ended.place.receive(ended.take, ended.letGo);
  else ended.letGo();
}

export async function discardRecording(): Promise<void> {
  const ended = await end();
  if (!ended) return;
  await removeTake(ended.take.id);
  ended.letGo();
  set({ phase: 'idle' });
}
