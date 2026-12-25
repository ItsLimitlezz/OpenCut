import { isAsrModelTier } from '../../shared/asr-models';
import {
  TRANSCRIPTION_DIARIZATION_KEY,
  TRANSCRIPTION_LANGUAGE_KEY,
  setAutoTranscribeIngest,
  setPreferredTranscriptionProvider,
} from './provider';
import { isTranscriptionProviderId } from './types';

/** Keep runtime transcription preferences in sync with server-saved settings. */
export function applyTranscriptionSettings(models: Record<string, string>): void {
  try {
    // Only a real server value becomes an explicit preference. An unset server
    // setting keeps following the app locale, so clear any stale stored value.
    const language = models.TRANSCRIPTION_LANGUAGE?.trim();
    if (language) localStorage.setItem(TRANSCRIPTION_LANGUAGE_KEY, language);
    else localStorage.removeItem(TRANSCRIPTION_LANGUAGE_KEY);
    localStorage.setItem(
      TRANSCRIPTION_DIARIZATION_KEY,
      models.TRANSCRIPTION_DIARIZATION === '0' ? '0' : '1',
    );
  } catch {
    // Best-effort; runtime language and diarization defaults remain in effect.
  }
  const provider = models.PREFERRED_TRANSCRIPTION_PROVIDER;
  setPreferredTranscriptionProvider(isTranscriptionProviderId(provider) ? provider : 'local');
  const ingest = models.AUTO_TRANSCRIBE_INGEST;
  if (ingest === 'off' || ingest === 'local' || ingest === 'all') setAutoTranscribeIngest(ingest);
  syncLocalAsrModel(models.LOCAL_ASR_MODEL);
}

/** Keep the runtime ASR model tier in sync with the saved setting ('' → auto). */
function syncLocalAsrModel(saved: string | undefined): void {
  try {
    // Validate against the catalog, never a hand-written list: a tier missing
    // here is discarded silently and the previous selection stays in force.
    if (isAsrModelTier(saved ?? '')) localStorage.setItem('cc.asrModel', saved ?? '');
  } catch {
    // Best-effort; the auto tier stays in effect.
  }
}
