// Where clips go. The editor's commands say nothing when they cannot do what was asked, so the
// tools look at the timeline afterwards. No WebGL imports: the server loads this too.
import {
  defaultTrackId,
  resolveTrackId,
  trackAlias,
  type TimelineItem,
  type TimelineState,
  type TrackId,
} from '../../editor/types';

type Place = Pick<TimelineItem, 'track' | 'startFrame' | 'durationInFrames'>;
type Reached = Place & { readonly note?: string; readonly error?: undefined } | { readonly error: string };

/** The track an add names, or the default one if it names none. */
export function trackForAdd(
  state: TimelineState,
  named: unknown,
  kind: 'video' | 'audio',
): { readonly track: TrackId; readonly error?: undefined } | { readonly track?: undefined; readonly error: string } {
  const track = named == null ? defaultTrackId(state, kind) : resolveTrackId(state, named, kind);
  if (track) return { track };
  const create = `Create one with edit_track action=create json={"trackType":"${kind}"}`;
  return {
    error: named == null
      ? `There is no ${kind} track. ${create}.`
      : `There is no ${kind} track "${String(named)}". ${create} and name it by the id in the answer, or omit track to use the default ${kind} track.`,
  };
}

/** The start an add names, as the editor stores it. */
export function startForAdd(named: unknown): number | undefined {
  return typeof named === 'number' ? Math.max(0, Math.round(named)) : undefined;
}

/** Commands leave a locked track as it is without a word. */
export function lockedTrackError(state: TimelineState, track: TrackId | undefined): string | null {
  return track && state.tracks?.[track]?.locked
    ? `Track ${trackAlias(state, track)} is locked. Unlock it first with edit_track action=update trackId=${trackAlias(state, track)} json={"locked":false}.`
    : null;
}

export function placeOf({ track, startFrame, durationInFrames }: TimelineItem): Place {
  return { track, startFrame, durationInFrames };
}

/**
 * Where a clip is after a command that should have put it at `wanted`. Clips on one track never
 * overlap, so the editor may have taken the nearest free place or left the clip where it was.
 */
export function placeReached(state: TimelineState, before: TimelineItem, wanted: Partial<Place>): Reached {
  const after = state.items.find(({ id }) => id === before.id) ?? before;
  const keys = ['track', 'startFrame', 'durationInFrames'] as const;
  if (keys.every((key) => wanted[key] === undefined || wanted[key] === after[key])) return placeOf(after);
  if (keys.some((key) => before[key] !== after[key])) {
    return {
      ...placeOf(after),
      note: 'This is not exactly the requested place. Other clips occupy part of it, the media is too short, or a clip that has to change with it has no room.',
    };
  }
  return {
    error: `Clip ${before.id} stays on ${trackAlias(state, before.track)} at frame ${before.startFrame} for ${before.durationInFrames} frames. `
      + 'Other clips on the track occupy the requested frames, its media is too short, a track is locked, or a clip that has to change with it has no room.',
  };
}

/** Run a command and return the clip it added, if it did add one. */
export function addedClip(getState: () => TimelineState, command: () => void): TimelineItem | undefined {
  const known = new Set(getState().items.map(({ id }) => id));
  command();
  return getState().items.find(({ id }) => !known.has(id));
}

/** Why a change that also moves other clips was not carried out. The editor does not say. */
function moveRefused(state: TimelineState): string {
  return Object.values(state.tracks ?? {}).some((track) => track?.locked)
    ? 'Another clip that would have to change with it is on a locked track or has no room to move.'
    : 'Another clip that would have to move with it has no room.';
}

export function notAddedError(state: TimelineState, track?: TrackId): string {
  return lockedTrackError(state, track) ?? `The clip was not added. ${moveRefused(state)}`;
}

/** Why a clip is still there after a command that should have removed it. */
export function notRemovedError(state: TimelineState, id: string): string | null {
  return state.items.some((item) => item.id === id) ? `Clip ${id} was not removed. ${moveRefused(state)}` : null;
}

export function startNote(requested: unknown, clip: TimelineItem): { note?: string } {
  return typeof requested === 'number' && requested !== clip.startFrame
    ? { note: 'Other clips occupy the requested frames of this track, so the clip went to the nearest free place. To show clips at the same time, put them on different tracks.' }
    : {};
}
