// Saved caption looks. The editor keeps them in the browser, for all projects; here every
// project has its own, so that a key for one project cannot see or change those of another.
import type { CaptionPreset } from '../../src/captions/presetStore.ts';
import { ApiError } from './contract.ts';
import { withLock } from './lock.ts';
import { recordStore, type StoredRecord } from './records.ts';

export type ProjectCaptionPreset = CaptionPreset & StoredRecord;

const MAX_PRESETS = 100;

export const captionPresets = recordStore<ProjectCaptionPreset>('caption-presets', (value) => (
  typeof value.name === 'string' && Number.isFinite(value.createdAt) ? value as unknown as ProjectCaptionPreset : null
));

/** By id or by name, in full: an abbreviation could mean another one tomorrow. */
export async function findCaptionPreset(projectId: string, idOrName: string): Promise<ProjectCaptionPreset | undefined> {
  const presets = await captionPresets.list(projectId);
  return presets.find(({ id }) => id === idOrName) ?? presets.find(({ name }) => name === idOrName);
}

/** Take turns, so that two callers cannot take one name or bring back a deleted preset. */
export const changeCaptionPresets = <T>(projectId: string, work: () => Promise<T>): Promise<T> => (
  withLock(`caption-presets:${projectId}`, work)
);

/** Store what `make` returns: a new preset, or an old one under a new name. */
export function storeCaptionPreset(projectId: string, make: () => Promise<ProjectCaptionPreset>): Promise<ProjectCaptionPreset> {
  return changeCaptionPresets(projectId, async () => {
    const preset = await make();
    const others = (await captionPresets.list(projectId)).filter(({ id }) => id !== preset.id);
    const taken = others.find(({ name }) => name === preset.name);
    if (taken) throw new ApiError('conflict', `This project already has a caption preset "${preset.name}" (${taken.id}). Choose another name, or delete that one first.`);
    if (others.length >= MAX_PRESETS) throw new ApiError('conflict', `This project already has ${MAX_PRESETS} caption presets. Delete one first.`);
    await captionPresets.write(preset);
    return preset;
  });
}
