// Transcriptions: the speech in the file of an asset, recognised by the local whisper.cpp. The words
// are stored with the asset. They belong to that file and not to a revision of the project, so the
// project may be edited while the work runs.
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { sourceRevisionOf } from '../../../src/editor/mediaSourceRevision.ts';
import { projectReduce } from '../../../src/editor/reducerProject.ts';
import type { MediaAsset } from '../../../src/editor/types.ts';
import { resolveOrHydrateUploadFile, uploadNameOfSource } from '../../media-dir.ts';
import { installedSpeechModel } from '../../speech/model.ts';
import { requireAudio, SpeechError, type SpeechResult, transcribeFile } from '../../speech/transcribe.ts';
import { isTranscribed } from '../attach-transcript.ts';
import { ApiError } from '../contract.ts';
import { storageFailure } from '../dispatch.ts';
import type { JobKind, JobTask } from '../job-kinds.ts';
import { DEFAULT_LIMITS } from '../job-limits.ts';
import { committedEdit, editKey, type JobError, type Outcome, type TaskError } from '../job-record.ts';
import { replaceDocument, requireProject } from '../transaction.ts';
import { publicMessage } from './export.ts';

export interface TranscribeArguments {
  readonly projectId: string;
  readonly assetId: string;
  readonly language?: string;
  readonly replace?: boolean;
}

interface TranscribeInput extends Pick<TranscribeArguments, 'language'> {
  readonly file: string;
  /** Size and time of the last change in milliseconds, all that a restored file keeps, which tell whether it is still the same file. */
  readonly version: string;
  readonly sourceRevision: string;
}

type TranscribeResult = Pick<TranscribeInput, 'sourceRevision'> & Omit<SpeechResult, 'text'>;

/** How long to wait before the next try when somebody else is editing the project. */
const RETRY_MS = 1_000;

const rejected = (message: string) => new ApiError('transcription_rejected', message);
const failed = (code: string, retryable: boolean, message: string): Outcome => ({ status: 'failed', error: { code, message, retryable } });
const hasWords = ({ name }: MediaAsset) => `"${name}" already has a transcript. Use it, or set replace to true to recognise its speech again.`;

async function fileVersion(file: string): Promise<string> {
  const { size, mtimeMs } = await stat(file);
  return `${size} ${Math.round(mtimeMs)}`;
}

async function requireSameFile({ file, version }: TranscribeInput): Promise<void> {
  if (await fileVersion(file).catch(() => undefined) === version) return;
  throw Object.assign(new Error('The media file was changed or removed while its speech was recognised. Start the transcription again.'), { code: 'source_changed' });
}

const transcribeTask: JobTask<TranscribeInput, TranscribeResult> = async (input, { shared, update }) => {
  const { file, language, sourceRevision } = input;
  await requireSameFile(input);
  const { text: _text, ...result } = await transcribeFile({
    file, language, workDir: shared, onProgress: update,
    signal: new AbortController().signal, // The service stops the process instead.
  });
  await requireSameFile(input);
  return { ...result, sourceRevision };
};

/** Errors that the same request would run into again. */
const LASTING = ['no_audio', 'unreadable_media', 'model_missing', 'unknown_language'];
const TEMPORARY = ['recognition_failed', 'timeout', 'source_changed'];

function failure(error: TaskError): JobError {
  if (storageFailure(error) === 'storage_full') {
    return { code: 'storage_full', message: 'The server ran out of disk space. Free some, then start the transcription again.', retryable: true };
  }
  const code = [...LASTING, ...TEMPORARY].find((known) => known === error.code) ?? 'transcription_failed';
  return { code, message: publicMessage(error), retryable: !LASTING.includes(code) };
}

/** Whether the edit can still succeed: the project has just changed, or somebody else is changing it. */
const isInTheWay = (error: unknown) => storageFailure(error) === 'project_busy'
  || (error instanceof ApiError && (error.code === 'stale_revision' || error.code === 'project_busy'));

export const transcribeKind: JobKind<TranscribeArguments, TranscribeInput, TranscribeResult> = {
  name: 'transcribe',
  scope: 'edit',
  lane: 'analysis',
  limits: DEFAULT_LIMITS,

  async accept({ projectId, assetId, language, replace }, signal) {
    const { doc, revision } = await requireProject(projectId);
    const asset = doc.assets.find(({ id }) => id === assetId);
    if (!asset) throw new ApiError('not_found', `No asset ${assetId} in this project. list_assets shows them.`);
    if (asset.kind !== 'audio' && asset.kind !== 'video') {
      throw rejected(`"${asset.name}" has no sound: its kind is "${asset.kind}". Choose an audio or video asset.`);
    }
    if (isTranscribed(asset) && !replace) throw new ApiError('conflict', hasWords(asset));
    if (!await installedSpeechModel()) {
      throw rejected('The server has no speech model, so it cannot transcribe. Its operator can run "occ doctor" there to see how to install one.');
    }
    const name = uploadNameOfSource(asset.src);
    const file = name && (await resolveOrHydrateUploadFile(name, undefined, signal))?.file;
    if (!file) throw rejected(`The file of "${asset.name}" is missing. Put it back, or import it again and use the new asset.`);
    await requireAudio(file, signal).catch((error: unknown) => {
      const code = error instanceof SpeechError && error.code;
      if (code === 'no_audio') throw rejected(`"${asset.name}" has no sound. Choose another asset.`);
      if (code === 'unreadable_media') throw rejected(`The file of "${asset.name}" cannot be read. Import a working one.`);
      throw error; // Not the fault of the file.
    });
    return {
      input: { file, version: await fileVersion(file), sourceRevision: sourceRevisionOf(asset), language },
      revision,
      details: { assetId },
      leftovers: [],
    };
  },

  task: async () => transcribeTask,

  committed: committedEdit,

  async commit(job, { words, sourceRevision, ...about }, _folder, signal) {
    const { projectId, assetId, replace } = job.request as unknown as TranscribeArguments;
    for (;;) {
      signal.throwIfAborted();
      try {
        const { doc, revision } = await requireProject(projectId);
        const asset = doc.assets.find(({ id }) => id === assetId);
        if (!asset) return failed('asset_removed', false, 'The asset was removed from the project while its speech was recognised.');
        if (sourceRevisionOf(asset) !== sourceRevision) {
          return failed('source_changed', true, `"${asset.name}" got another file while its speech was recognised. Start the transcription again.`);
        }
        // Somebody else may have been faster.
        if (isTranscribed(asset) && !replace) return failed('transcript_exists', false, hasWords(asset));
        const next = projectReduce(doc, {
          type: 'pool.setTranscription', id: assetId, patch: { transcript: words, transcribeStatus: 'done', transcribeError: undefined },
        });
        const { transcriptGenerationId } = next.assets.find(({ id }) => id === assetId)!;
        const outcome: Outcome = { status: 'completed', output: { assetId, words: words.length, transcriptGenerationId, ...about } };
        await replaceDocument({ projectId, expectedRevision: revision, doc: next, changedBy: job.createdBy, alongside: { [editKey(job)]: outcome } });
        return outcome;
      } catch (error) {
        if (!isInTheWay(error)) throw error;
        // Hours of work may be in these words, so they wait as long as it takes. cancel_job ends it.
        await delay(RETRY_MS, undefined, { signal }).catch(() => undefined);
      }
    }
  },

  failure,
};
