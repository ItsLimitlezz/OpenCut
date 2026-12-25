// File inputs open the system's picker, which a controller cannot use and which
// Steam's Gaming Mode does not show. In the handheld layout the ones that take
// media open the file browser instead. The files of a server's page are on the
// handheld, which only the system's picker can read.
import { useEffect, useState } from 'react';
import type { AgentContext } from '../agent/context';
import { hostPathsToAssets } from '../agent/tools/agent-path-import-tools';
import { onOwnMachine } from '../hosted/availability';
import { hostFile } from '../media/hostFile';

export type PickableKind = 'video' | 'audio' | 'image';

export interface FilePick {
  readonly kinds: readonly PickableKind[];
  readonly multiple: boolean;
  /** Hand the files at these paths to the input, as if they had been picked there. */
  give(paths: readonly string[], ctx: AgentContext): Promise<void>;
  /** The system's picker, for files on another machine. */
  useSystemPicker(): void;
}

const KINDS: readonly PickableKind[] = ['video', 'audio', 'image'];
/** Only bytes in memory can be handed to an input that reads the file itself. */
const MAX_READ_BYTES = 512 * 1024 ** 2;

/** What an input's `accept` allows, or null if it is not for media. */
export function acceptedKinds(accept: string): readonly PickableKind[] | null {
  if (!accept.trim()) return KINDS;
  const kinds = KINDS.filter((kind) => accept.includes(`${kind}/`));
  return kinds.length ? kinds : null;
}

async function filesAt(paths: readonly string[], ctx: AgentContext, content: boolean): Promise<File[]> {
  const assets = await hostPathsToAssets(paths, ctx);
  return Promise.all(assets.map(async (asset) => {
    if (!content) return hostFile(asset);
    if ((asset.sourceSize ?? 0) > MAX_READ_BYTES) throw new Error('文件太大，请先导入到素材库');
    const response = await fetch(asset.src);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return hostFile(asset, [await response.blob()]);
  }));
}

/** The file input that is waiting for a choice, if any. */
export function useFileInputs(): { pick: FilePick | null; done: () => void } {
  const [pick, setPick] = useState<FilePick | null>(null);
  useEffect(() => {
    if (!onOwnMachine()) return;
    let system = false;
    const onClick = (event: Event): void => {
      const input = event.target;
      if (system || !(input instanceof HTMLInputElement) || input.type !== 'file' || input.webkitdirectory || 'systemPicker' in input.dataset) return;
      const kinds = acceptedKinds(input.accept);
      if (!kinds) return;
      event.preventDefault();
      setPick({
        kinds, multiple: input.multiple,
        async give(paths, ctx) {
          const chosen = new DataTransfer();
          // `data-media-import`: goes straight to importMedia, which needs no content.
          for (const file of await filesAt(paths, ctx, !('mediaImport' in input.dataset))) chosen.items.add(file);
          input.files = chosen.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        },
        useSystemPicker() {
          system = true;
          input.click();
          system = false;
        },
      });
    };
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
  }, []);
  return { pick, done: () => setPick(null) };
}
