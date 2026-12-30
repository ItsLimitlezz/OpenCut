// Turns the open sources into one or two files that begin together and stop together.
import type { Sources } from './devices';
import type { RecordedRole } from './settings';

interface PlannedPart {
  readonly role: RecordedRole;
  readonly stream: MediaStream;
}

export interface SessionPart {
  readonly role: RecordedRole;
  readonly type: string;
  /** Milliseconds after the first part. */
  readonly delay: number;
}

export interface Session {
  readonly parts: readonly SessionPart[];
  /** Milliseconds recorded so far, without the pauses. */
  elapsed(): number;
  pause(): void;
  resume(): void;
  /** Resolves once every file is written to its end. The sources stay open. */
  stop(): Promise<void>;
}

const CHUNK_MS = 1000;
const START_WAIT_MS = 5000;
const AUDIO_BITS = 128_000;
/** Enough for sharp text on a big screen, and for a camera. */
const VIDEO_BITS: Record<RecordedRole, number> = { screen: 12_000_000, camera: 8_000_000, voice: 0 };

// Safari records MP4 with the help of the graphics card. The others do WebM best, whose sound needs no conversion.
const isSafari = () => /^((?!chrome|chromium|android).)*safari/i.test(navigator.userAgent);
const WEBM = ['video/webm;codecs=vp8,opus', 'video/webm'];
const MP4 = ['video/mp4'];
const SOUND = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

const typeFor = (role: RecordedRole): string | undefined => {
  const types = role === 'voice' ? SOUND : isSafari() ? [...MP4, ...WEBM] : [...WEBM, ...MP4];
  return types.find((type) => MediaRecorder.isTypeSupported(type));
};

/** One sound track from several. A file has room for one. */
function mixed(streams: readonly MediaStream[], context: () => AudioContext): MediaStreamTrack[] {
  const heard = streams.filter((stream) => stream.getAudioTracks().length);
  if (heard.length < 2) return heard.flatMap((stream) => stream.getAudioTracks());
  const audio = context();
  // Safari lets it wait if no click came right before, and the file would have no sound.
  audio.resume().catch(() => undefined);
  const target = audio.createMediaStreamDestination();
  for (const stream of heard) audio.createMediaStreamSource(stream).connect(target);
  return target.stream.getAudioTracks();
}

/**
 * The voice goes with the camera, because lips and words must stay together. Without a camera it goes with the
 * screen, and alone if there is no picture. What the computer plays always goes with the screen.
 */
function plan({ screen, camera, microphone }: Sources, context: () => AudioContext): PlannedPart[] {
  const parts: PlannedPart[] = [];
  const voice = microphone ? [microphone] : [];
  if (screen) {
    parts.push({ role: 'screen', stream: new MediaStream([
      ...screen.getVideoTracks(), ...mixed([screen, ...(camera ? [] : voice)], context),
    ]) });
  }
  if (camera) parts.push({ role: 'camera', stream: new MediaStream([...camera.getVideoTracks(), ...mixed(voice, context)]) });
  if (!parts.length && microphone) parts.push({ role: 'voice', stream: microphone });
  return parts;
}

function clock() {
  let since: number | null = performance.now();
  let before = 0;
  return {
    elapsed: () => before + (since === null ? 0 : performance.now() - since),
    pause: () => { if (since !== null) { before += performance.now() - since; since = null; } },
    resume: () => { since ??= performance.now(); },
  };
}

const happened = (recorder: MediaRecorder, event: 'start' | 'stop') => new Promise<number>((resolve) => {
  recorder.addEventListener(event, () => resolve(performance.now()), { once: true });
});
const later = (ms: number) => new Promise<number>((resolve) => { setTimeout(() => resolve(performance.now()), ms); });

export async function startSession(
  sources: Sources,
  onChunk: (role: RecordedRole, index: number, data: Blob) => void,
  onEnd: () => void,
): Promise<Session> {
  let context: AudioContext | undefined;
  const planned = plan(sources, () => (context ??= new AudioContext()));
  const recorders = planned.map(({ role, stream }) => {
    const recorder = new MediaRecorder(stream, {
      mimeType: typeFor(role), audioBitsPerSecond: AUDIO_BITS, ...(VIDEO_BITS[role] && { videoBitsPerSecond: VIDEO_BITS[role] }),
    });
    let index = 0;
    recorder.ondataavailable = ({ data }) => { if (data.size) onChunk(role, index++, data); };
    return { role, recorder, started: happened(recorder, 'start'), stopped: happened(recorder, 'stop') };
  });
  // "Stop sharing" in the browser, an unplugged camera: the recording ends there, with everything until then.
  const tracks = [...sources.screen?.getVideoTracks() ?? [], ...sources.camera?.getTracks() ?? [], ...sources.microphone?.getTracks() ?? []];
  const end = () => onEnd();
  tracks.forEach((track) => track.addEventListener('ended', end));
  recorders.forEach(({ recorder }) => { recorder.addEventListener('error', end); });
  const stop = async () => {
    tracks.forEach((track) => track.removeEventListener('ended', end));
    recorders.forEach(({ recorder }) => { if (recorder.state !== 'inactive') recorder.stop(); });
    await Promise.all(recorders.map(({ stopped }) => Promise.race([stopped, later(START_WAIT_MS)])));
    await context?.close().catch(() => undefined);
  };
  try {
    recorders.forEach(({ recorder }) => recorder.start(CHUNK_MS));
  } catch (error) {
    await stop();
    throw error;
  }
  const times = await Promise.all(recorders.map(({ started }) => Promise.race([started, later(START_WAIT_MS)])));
  const time = clock();
  return {
    parts: recorders.map(({ role, recorder }, index) => ({
      role, type: recorder.mimeType || typeFor(role) || '', delay: Math.round(times[index]! - Math.min(...times)),
    })),
    elapsed: time.elapsed,
    pause: () => { recorders.forEach(({ recorder }) => { if (recorder.state === 'recording') recorder.pause(); }); time.pause(); },
    resume: () => { recorders.forEach(({ recorder }) => { if (recorder.state === 'paused') recorder.resume(); }); time.resume(); },
    stop: () => { time.pause(); return stop(); },
  };
}
