import type { MediaAsset, TimelineItem, TimelineState } from './types';

/**
 * A timeline that shows `asset` alone, at its own size. It takes only frame rate and canvas from
 * `base`: captions, a watermark or a hidden track of that timeline would change the picture.
 */
export function assetPreviewState(
  base: Pick<TimelineState, 'fps' | 'width' | 'height'>,
  asset: MediaAsset,
): TimelineState {
  const common = {
    id: `preview_${asset.id}`,
    track: 'V1',
    startFrame: 0,
    durationInFrames: Math.max(1, asset.durationInFrames),
    name: asset.name,
    width: asset.width,
    height: asset.height,
  };
  let item: TimelineItem;
  if (asset.kind === 'motion-graphic') {
    item = { ...common, kind: 'motion-graphic', templateId: asset.id, code: asset.code, props: asset.props ?? {} };
  } else if (asset.kind === 'image' || asset.kind === 'svg') {
    item = { ...common, kind: 'image', src: asset.src };
  } else {
    item = { ...common, kind: 'video', src: asset.src };
  }
  return {
    fps: base.fps,
    width: asset.width ?? base.width,
    height: asset.height ?? base.height,
    items: [item],
    selectedId: null,
  };
}
