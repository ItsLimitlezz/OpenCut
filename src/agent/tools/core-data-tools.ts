import type { AgentContext } from '../context';
import {
  ASPECT_PRESETS,
  resolveTrackId,
  timelineTrackIds,
  trackAlias,
  trackKind,
  type AspectFit,
  type TimelineItem,
} from '../../editor/types';
import { addedClip, lockedTrackError, notRemovedError, placeOf, placeReached } from './clip-placement';
import { unknownPropsError } from './edit-item-fields';
import { projectTimelineItem } from './timeline-item-projection';

type Args = Record<string, unknown>;

export const CORE_DATA_TOOL_NAMES = new Set([
  'read_timeline',
  'update_item_props',
  'move_item',
  'set_item_timing',
  'duplicate_item',
  'remove_item',
  'split_item',
  'clear_timeline',
  'set_aspect_ratio',
]);

function findItem(ctx: AgentContext, itemId: unknown) {
  const id = String(itemId ?? '');
  if (!id) return null;
  return ctx.getState().items.find((item) => item.id === id || item.id.startsWith(id)) ?? null;
}

function readTimeline(ctx: AgentContext): unknown {
  const state = ctx.getState();
  return {
    fps: state.fps,
    tracks: timelineTrackIds(state).map((id) => ({
      id,
      alias: trackAlias(state, id),
      trackType: trackKind(state, id),
    })),
    items: state.items.map((item) => ({
      ...projectTimelineItem(item, state, ctx.getDoc().assets),
      props: item.props,
      zoom: item.zoom ?? null,
      effects: (item.effects ?? []).map((effect) => ({
        effectId: effect.id,
        assetId: effect.assetId,
        overrides: effect.overrides ?? {},
      })),
    })),
    transitions: (state.transitions ?? []).map((transition) => ({
      id: transition.id,
      type: transition.type,
      assetId: `builtin:tr-${transition.type}`,
      durationInFrames: transition.durationInFrames,
      outgoingItemId: transition.outgoingItemId,
      incomingItemId: transition.incomingItemId,
      trackId: transition.trackId,
    })),
  };
}

/** A frame number as the editor stores it. */
function frame(value: unknown, least: number): number | undefined {
  return value === undefined ? undefined : Math.max(least, Math.round(value as number));
}

function setItemTiming(item: TimelineItem, args: Args, ctx: AgentContext): unknown {
  let place: ReturnType<typeof placeReached> = placeOf(item);
  if (args.startFrame !== undefined || args.durationInFrames !== undefined) {
    ctx.commands.setItemTiming(item.id, {
      startFrame: args.startFrame as number,
      durationInFrames: args.durationInFrames as number,
      ripple: args.ripple === true,
    });
    place = placeReached(ctx.getState(), item, {
      startFrame: frame(args.startFrame, 0),
      durationInFrames: frame(args.durationInFrames, 1),
    });
    if (place.error !== undefined) return place;
  }
  const fps = ctx.getState().fps;
  const toFrames = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value * fps))
    : undefined;
  const fadeInFrames = toFrames(args.fadeInSeconds);
  const fadeOutFrames = toFrames(args.fadeOutSeconds);
  if (fadeInFrames !== undefined || fadeOutFrames !== undefined) {
    ctx.commands.setItemFade(item.id, { fadeInFrames, fadeOutFrames });
  }
  const stored = findItem(ctx, item.id)!; // No fade is longer than its clip.
  return {
    ok: true,
    itemId: item.id,
    ...place,
    ripple: args.ripple === true,
    ...(fadeInFrames !== undefined ? { fadeInFrames: stored.fadeInFrames ?? 0 } : {}),
    ...(fadeOutFrames !== undefined ? { fadeOutFrames: stored.fadeOutFrames ?? 0 } : {}),
  };
}

function mutateItem(name: string, args: Args, ctx: AgentContext): unknown {
  const item = findItem(ctx, args.itemId);
  if (!item) return { error: `no item ${args.itemId}` };
  const locked = lockedTrackError(ctx.getState(), item.track);
  if (locked) return { error: locked };
  if (name === 'set_item_timing') return setItemTiming(item, args, ctx);
  if (name === 'update_item_props') {
    const props = (args.props ?? {}) as Args;
    const unknown = unknownPropsError(item, props);
    if (unknown) return { error: unknown };
    ctx.commands.updateItemProps(item.id, props);
    return { ok: true, itemId: item.id, updated: Object.keys(props) };
  }
  if (name === 'move_item') {
    const kind = item.kind === 'audio' ? 'audio' : 'video';
    const track = args.track === undefined ? undefined : resolveTrackId(ctx.getState(), args.track, kind);
    if (args.track !== undefined && !track) return { error: `no compatible track ${args.track}` };
    ctx.commands.moveItem(item.id, { track: track ?? undefined, startFrame: args.startFrame as number });
    const place = placeReached(ctx.getState(), item, { track: track ?? undefined, startFrame: frame(args.startFrame, 0) });
    return place.error === undefined ? { ok: true, itemId: item.id, ...place } : place;
  }
  if (name === 'remove_item') {
    if (args.ripple === true) ctx.commands.rippleDeleteItem(item.id);
    else ctx.commands.removeItem(item.id);
    const error = notRemovedError(ctx.getState(), item.id);
    return error ? { error } : { ok: true, removed: item.name, ripple: args.ripple === true };
  }
  if (name === 'duplicate_item') {
    const copy = addedClip(ctx.getState, () => ctx.commands.duplicateItem(item.id));
    return copy
      ? { ok: true, duplicated: item.name, itemId: copy.id, ...placeOf(copy) }
      : { error: `Clip ${item.id} could not be duplicated.` };
  }
  const second = addedClip(ctx.getState, () => ctx.commands.splitItem(item.id, Number(args.atFrame)));
  if (!second) {
    const last = item.startFrame + item.durationInFrames - 1;
    return { error: `Clip ${item.id} covers the frames ${item.startFrame} to ${last}. Split it at a later one of them, not at ${String(args.atFrame)}.` };
  }
  const first = findItem(ctx, item.id)!;
  return { ok: true, itemId: first.id, ...placeOf(first), newItem: { itemId: second.id, ...placeOf(second) } };
}

function mutateProject(name: string, args: Args, ctx: AgentContext): unknown {
  if (name === 'clear_timeline') {
    ctx.commands.clearTimeline();
    return { ok: true };
  }
  const preset = ASPECT_PRESETS.find((candidate) => candidate.label === String(args.ratio));
  if (!preset) return { error: `unknown ratio ${args.ratio}` };
  const fit = (args.fit as AspectFit) ?? ctx.getState().fit ?? 'contain';
  ctx.commands.setAspect(preset.width, preset.height, fit);
  return { ok: true, ratio: preset.label, width: preset.width, height: preset.height, fit };
}

export function execCoreDataTool(name: string, args: Args, ctx: AgentContext): unknown | undefined {
  if (name === 'read_timeline') return readTimeline(ctx);
  if (name === 'clear_timeline' || name === 'set_aspect_ratio') return mutateProject(name, args, ctx);
  if ([
    'update_item_props',
    'move_item',
    'set_item_timing',
    'duplicate_item',
    'remove_item',
    'split_item',
  ].includes(name)) return mutateItem(name, args, ctx);
  return undefined;
}
