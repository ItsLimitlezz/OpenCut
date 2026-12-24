// Finds the speech model that recognition runs with. It never downloads one: a server may have no
// network, and the image already holds its model.
import { resolveGgmlPath } from '../../shared/asr-ggml-cache.ts';
import { asrModelEntry } from '../../shared/asr-models.ts';
import { modelCacheDir } from '../plugins/hf-proxy.ts';
import { fileMatchesIntegrity } from '../plugins/hf-integrity.ts';

/** Small hears clearly more than base, and larger models are slow without a GPU. */
const DEFAULT_TIER = 'small';

export interface SpeechModel {
  readonly tier: string;
  readonly path: string;
  readonly sha256: string;
}

/**
 * The model of the tier in OPENCHATCUT_ASR_MODEL, from OPENCHATCUT_ASR_MODEL_DIR or else the
 * folder that the editor downloads models to. A file that is incomplete or altered does not count.
 */
export async function installedSpeechModel(): Promise<SpeechModel | null> {
  const tier = process.env.OPENCHATCUT_ASR_MODEL?.trim() || DEFAULT_TIER;
  const file = asrModelEntry(tier)?.ggmlFile;
  if (!file) return null;
  const configured = process.env.OPENCHATCUT_ASR_MODEL_DIR?.trim();
  for (const folder of [...(configured ? [configured] : []), modelCacheDir()]) {
    const path = resolveGgmlPath(folder, file.fileName);
    if (await fileMatchesIntegrity(path, file)) return { tier, path, sha256: file.sha256 };
  }
  return null;
}
