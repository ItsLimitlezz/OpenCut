import type { AgentContext } from '../context';
import type { ClipEffect, TimelineItem, TransitionType, ZoomEffect } from '../../editor/types';
import { applyGeneric } from './edit-item-generic';
import { transitionAssetId } from './library-catalog';
import { addedClip, lockedTrackError, notAddedError, notRemovedError, placeOf, placeReached, startNote } from './clip-placement';
import { describeClip, findItem, type OpResult } from './edit-item-shared';
import { replaceTimelineItemAsset } from './edit-item-pool-replacement';

export function commitPlan(ctx: AgentContext, plan: OpResult, ripple = false): OpResult {
  if (!plan.ok || plan.error) return plan;
  const name = String(plan.plan);
  const target = findItem(ctx.getState().items, plan.itemId ?? plan.targetItemId ?? plan.incomingItemId);
  const locked = lockedTrackError(ctx.getState(), target?.track ?? plan.track as string | undefined);
  if (locked) return { error: locked };
  if (['setZoom', 'addEffect', 'updateEffect', 'setEffects', 'clearZoom'].includes(name)) {
    return commitVisualPlan(ctx, plan);
  }
  if (['addTransition', 'setTransition', 'removeTransition'].includes(name)) {
    return commitTransitionPlan(ctx, plan);
  }
  const add = ADD_PLANS[name];
  if (add) return commitAdd(ctx, plan, ripple, add);
  if (name === 'replacePoolAsset') return commitPoolAssetReplacement(ctx, plan);
  if (name === 'genericUpdate' && target) return commitUpdate(ctx, plan, target);
  const result = applyGeneric(plan, ctx.commands) ?? { error: `unknown plan ${name}` };
  const error = name === 'genericDelete' ? notRemovedError(ctx.getState(), String(plan.itemId)) : null;
  return error ? { error } : result;
}

type CommitAdd = (ctx: AgentContext, plan: OpResult, ripple: boolean) => OpResult;

const ADD_PLANS: Partial<Record<string, CommitAdd>> = {
  addAudio: commitAudioPlan,
  addMg: commitMotionGraphicPlan,
  addMedia: commitMediaPlan,
  addText: commitTextPlan,
  addSolid: commitSolidPlan,
};

/** Reports the clip as the editor stored it: it may not be where the plan wanted it. */
function commitAdd(ctx: AgentContext, plan: OpResult, ripple: boolean, commit: CommitAdd): OpResult {
  let result: OpResult = {};
  const clip = addedClip(ctx.getState, () => { result = commit(ctx, plan, ripple); });
  if (result.error) return result;
  if (!clip) return { error: notAddedError(ctx.getState()) };
  const place = { name: clip.name, ...placeOf(clip) };
  return {
    ...result,
    ...(result.placed ? {} : place),
    placed: { ...result.placed as OpResult, itemId: clip.id, ...place },
    ...startNote(plan.startFrame, clip),
  };
}

/** The result of an add or update as it is after the last one of its call, which may have changed what it did. */
export function resultNow(ctx: AgentContext, result: OpResult): OpResult {
  if (result.kind === 'transition') return transitionNow(ctx, result);
  const placed = result.placed as OpResult | undefined;
  const clip = findItem(ctx.getState().items, placed?.itemId ?? result.itemId);
  if (!clip) return result;
  const place = placeOf(clip);
  return {
    ...result,
    ...(result.effects ? describeClip(clip) : {}),
    ...(result.applied ? { applied: clip.zoom } : {}),
    ...(result.startFrame === undefined ? {} : place),
    ...(placed ? { placed: { ...placed, ...place } } : {}),
  };
}

function transitionNow(ctx: AgentContext, result: OpResult): OpResult {
  const key = result.transition ? 'transition' : 'patch';
  const told = result[key] as OpResult;
  const stored = ctx.getState().transitions?.find(({ id }) => id === (told.id ?? result.id));
  return stored
    ? { ...result, [key]: { ...told, type: stored.type, durationInFrames: stored.durationInFrames } }
    : { ...result, note: 'A later entry of this call removed this transition: its two clips no longer meet, another one took its place, or it was deleted.' };
}

function commitUpdate(ctx: AgentContext, plan: OpResult, before: TimelineItem): OpResult {
  const result = applyGeneric(plan, ctx.commands)!;
  const { track, startFrame, durationInFrames, srcInFrame } = plan as Partial<TimelineItem>;
  const after = findItem(ctx.getState().items, before.id) ?? before;
  const speed = after.playbackRate ?? 1;
  if (plan.speed !== undefined && plan.speed !== speed) {
    return { error: `Clip ${before.id} stays at speed ${speed}. At another one it would run into a later clip of its track, or it is audio that plays by its transcript.` };
  }
  const place = placeReached(ctx.getState(), before, {
    track,
    startFrame,
    // A new speed changes the length again.
    ...(plan.speed === undefined && durationInFrames !== undefined
      ? { durationInFrames: Math.max(1, Math.round(durationInFrames)) }
      : {}),
  });
  const sourceStart = before.srcInFrame ?? 0;
  if (place.error === undefined && srcInFrame !== undefined && srcInFrame !== sourceStart && (after.srcInFrame ?? 0) === sourceStart) {
    return { error: `Clip ${before.id} still starts at source frame ${sourceStart}. A clip that is linked with it is on a locked track or has no source to start from, other clips occupy the frames that it would need, or it has nothing to play from there.` };
  }
  return { ...result, ...place };
}

function commitPoolAssetReplacement(ctx: AgentContext, plan: OpResult): OpResult {
  const doc = ctx.getDoc();
  const asset = doc.assets.find((candidate) => candidate.id === plan.assetId);
  if (!asset) return { error: `pool asset vanished: ${String(plan.assetId)}` };
  const next = replaceTimelineItemAsset(doc, doc.activeTimelineId, String(plan.itemId), asset, {
    durationInFrames: Number(plan.durationInFrames),
    srcInFrame: typeof plan.srcInFrame === 'number' ? plan.srcInFrame : undefined,
  });
  ctx.commands.applyDoc(next);
  return {
    ok: true,
    plan: 'replacePoolAsset',
    itemId: plan.itemId,
    assetId: asset.id,
    kind: asset.kind,
    track: next.timelines.find((timeline) => timeline.id === next.activeTimelineId)
      ?.items.find((item) => item.id === plan.itemId)?.track,
    startFrame: next.timelines.find((timeline) => timeline.id === next.activeTimelineId)
      ?.items.find((item) => item.id === plan.itemId)?.startFrame,
    durationInFrames: plan.durationInFrames,
    sourceStartFrame: plan.sourceStartFrame,
    sourceDurationInFrames: plan.sourceDurationInFrames,
  };
}

function commitVisualPlan(ctx: AgentContext, plan: OpResult): OpResult {
  if (plan.plan === 'setZoom') return commitZoom(ctx, plan);
  if (plan.plan === 'addEffect' || plan.plan === 'updateEffect') {
    const item = findItem(ctx.getState().items, plan.targetItemId)!;
    const effects = plan.plan === 'addEffect'
      ? [...(item.effects ?? []), plan.effect as ClipEffect]
      : (item.effects ?? []).map((effect, index) =>
        index === Number(plan.index) ? plan.effect as ClipEffect : effect);
    ctx.commands.setItemEffects(item.id, effects);
    return { ok: true, kind: 'effect', ...describeClip({ ...item, effects }) };
  }
  if (plan.plan === 'setEffects') {
    ctx.commands.setItemEffects(String(plan.targetItemId), plan.effects as ClipEffect[]);
    return { ok: true, deleted: 'effect', itemId: plan.targetItemId, remaining: plan.remaining };
  }
  ctx.commands.setItemZoom(String(plan.targetItemId), null);
  return { ok: true, deleted: 'zoom', itemId: plan.targetItemId };
}

function commitZoom(ctx: AgentContext, plan: OpResult): OpResult {
  ctx.commands.setItemZoom(String(plan.targetItemId), plan.zoom as ZoomEffect);
  const clip = findItem(ctx.getState().items, plan.targetItemId)!;
  return { ok: true, kind: 'zoom', ...describeClip(clip), applied: clip.zoom };
}

function commitTransitionPlan(ctx: AgentContext, plan: OpResult): OpResult {
  if (plan.plan === 'setTransition') {
    ctx.commands.setTransition(
      String(plan.id),
      plan.patch as Partial<{ type: TransitionType; durationInFrames: number }>,
    );
    const stored = ctx.getState().transitions?.find(({ id }) => id === plan.id);
    if (!stored) return { error: `Transition ${String(plan.id)} cannot stay: its two clips do not meet.` };
    return { ok: true, kind: 'transition', id: plan.id, patch: { type: stored.type, durationInFrames: stored.durationInFrames } };
  }
  if (plan.plan === 'removeTransition') {
    ctx.commands.removeTransition(String(plan.id));
    return { ok: true, deleted: 'transition', id: plan.id };
  }
  const id = ctx.commands.addTransition(
    String(plan.incomingItemId),
    plan.type as TransitionType,
    plan.durationInFrames as number | undefined,
    plan.custom as { frag: string; uniforms: Record<string, number>; label: string } | undefined,
  );
  return {
    ok: true,
    kind: 'transition',
    transition: {
      id,
      type: plan.type,
      assetId: plan.assetId ?? transitionAssetId(plan.type as TransitionType),
      durationInFrames: plan.durationInFrames,
      outgoingItemId: plan.outgoingItemId,
      incomingItemId: plan.incomingItemId,
    },
  };
}

function commitAudioPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  ctx.commands.addAudio(
    {
      id: `sfx_${plan.sfxId}`,
      name: String(plan.name),
      category: 'sfx',
      src: String(plan.src),
      durationInFrames: Number(plan.durationInFrames),
    },
    {
      track: plan.track as string | undefined,
      startFrame: plan.startFrame as number | undefined,
      ripple,
    },
  );
  return {
    ok: true,
    kind: 'audio',
    soundId: plan.sfxId,
    ripple,
  };
}

function commitMotionGraphicPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  const template = ctx.templates.find((item) => item.id === plan.templateId);
  if (!template) return { error: `template vanished: ${plan.templateId}` };
  ctx.commands.addMotionGraphic(template, {
    track: plan.track as string | undefined,
    startFrame: plan.startFrame as number | undefined,
    ripple,
  });
  return {
    ok: true,
    kind: 'motion-graphic',
    templateId: template.id,
    ripple,
  };
}

function commitMediaPlan(ctx: AgentContext, plan: OpResult): OpResult {
  const asset = (ctx.getDoc().assets ?? []).find((item) => item.id === plan.assetId);
  if (!asset) return { error: `pool asset vanished: ${String(plan.assetId)}` };
  const placed = typeof plan.durationInFrames === 'number'
    ? { ...asset, durationInFrames: Number(plan.durationInFrames) }
    : asset;
  ctx.commands.addMediaItem(placed, {
    track: plan.track as string,
    startFrame: plan.startFrame as number | undefined,
    srcInFrame: plan.srcInFrame as number | undefined,
  });
  return {
    ok: true,
    kind: plan.kind,
    placed: {
      assetId: asset.id,
      kind: asset.kind,
      srcInFrame: plan.srcInFrame,
    },
  };
}

function commitTextPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  ctx.commands.addTextClip({
    track: plan.track as string | undefined,
    startFrame: plan.startFrame as number | undefined,
    durationInFrames: plan.durationInFrames as number | undefined,
    ripple,
    name: plan.name as string | undefined,
    text: plan.text as string | undefined,
    fontSize: plan.fontSize as number | undefined,
    color: plan.color as string | undefined,
    fontWeight: plan.fontWeight as number | undefined,
    align: plan.align as 'left' | 'center' | 'right' | undefined,
  });
  return {
    ok: true,
    kind: 'text',
    placed: {
      text: plan.text,
      color: plan.color,
      fontSize: plan.fontSize,
    },
    ripple,
  };
}

function commitSolidPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  ctx.commands.addSolidItem({
    track: plan.track as string | undefined,
    startFrame: plan.startFrame as number | undefined,
    durationInFrames: plan.durationInFrames as number | undefined,
    color: plan.color as string | undefined,
    name: plan.name as string | undefined,
    ripple,
  });
  return {
    ok: true,
    kind: 'solid',
    placed: {
      color: plan.color ?? '#1a1a1a',
    },
    ripple,
  };
}
