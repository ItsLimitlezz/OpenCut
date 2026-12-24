// A file chosen in the handheld file browser is already on the machine that runs
// OpenChatCut. It travels through the editor's file inputs as a File without
// content; importMedia hands out the finished asset instead of uploading it.
import type { MediaAsset } from '../editor/types';

const assets = new WeakMap<File, MediaAsset>();

const MIME: Partial<Record<MediaAsset['kind'], string>> = {
  video: 'video/mp4', audio: 'audio/mpeg', image: 'image/png', gif: 'image/gif', svg: 'image/svg+xml',
};

export function hostFile(asset: MediaAsset, content: BlobPart[] = []): File {
  const file = new File(content, asset.name, { type: MIME[asset.kind], lastModified: asset.sourceModifiedAt });
  assets.set(file, asset);
  return file;
}

export const hostFileAsset = (file: File): MediaAsset | undefined => assets.get(file);
