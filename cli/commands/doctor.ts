import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rmdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ensureBrowser } from '@remotion/renderer';
import { ffmpegBin, ffprobeBin, sileroVadBin, whisperCliBin, whisperVadBin } from '../../server/media-binaries.ts';
import { configuredProviders } from '../../server/headless/agent-models.ts';
import { loadProviderKeys } from '../../server/headless/provider-keys.ts';
import { getKey, type KeyName } from '../../server/keystore.ts';
import { requireLibraryInPlace } from '../../server/library-move/guard.ts';
import { uploadDir } from '../../server/media-dir.ts';
import { runtimeProfile } from '../../server/runtime-profile.ts';
import { currentTool, startedVersion, toolFolder } from '../../server/link-import/tool.ts';
import { withWorkFolder } from '../../server/link-import/run.ts';
import { installedSpeechModel } from '../../server/speech/model.ts';
import { rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { printJson, writeStdout } from '../output.ts';
import { CLI_PUBLIC_DIR as publicDir } from '../profile.ts';

const run = promisify(execFile);
/** Long, because a busy server needs many seconds to load a browser. */
const PROBE = { timeout: 30_000 };

const SPEECH_HINT = 'Transcription is off. Run node scripts/sync-asr-model.mjs small ~/.openchatcut/asr-models, '
  + 'or check OPENCHATCUT_ASR_MODEL (tiny, base, small, medium or large-v3-turbo) and OPENCHATCUT_ASR_MODEL_DIR. '
  + 'A whisper-cli of your own needs whisper-vad-speech-segments beside it.';

const AGENT_HINT = 'The built-in agent is off, because no model provider is set up. '
  + 'Let OPENCHATCUT_PROVIDER_KEYS_FILE name a file with a key such as LLM_ANTHROPIC_API_KEY=...';
const LINK_HINT = 'There is no working yt-dlp, which imports from the pages of videos. The first such import downloads it, '
  + 'and so does the update in the import dialog. Check the connection, or OPENCHATCUT_YTDLP_PATH if it is set.';
/** The service runs without these. */
const OPTIONAL = ['speech', 'agent', 'yt-dlp'];

async function writable(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await rmdir(await mkdtemp(join(path, '.occ-probe-')));
}

async function asset(path: string): Promise<void> {
  await access(path, constants.R_OK);
  const info = await stat(path);
  if (!info.isFile() || !info.size) throw new Error('missing asset');
}

// Do not let a readiness probe silently install software or contact a provider.
async function chromium(): Promise<void> {
  const browser = await ensureBrowser({
    browserExecutable: process.env.CC_BROWSER_EXECUTABLE || null,
    logLevel: 'error',
    onBrowserDownload: () => { throw new Error('missing browser'); },
  });
  if (!('path' in browser)) throw new Error('missing browser');
  await run(browser.path, ['--version'], PROBE);
}

interface RuntimeCheck {
  readonly name: string;
  readonly ok: boolean;
  /** Of a program that changes on its own. */
  readonly version?: string;
  readonly hint?: string;
  /** Says that the service runs without it. */
  readonly optional?: boolean;
}

export async function checkRuntime(): Promise<RuntimeCheck[]> {
  const profile = runtimeProfile();
  const bundle = process.env.CC_REMOTION_BUNDLE;
  const checks = [
    ['storage', 'Check permissions on the library and media directories, and whether their disk is mounted.', async () => {
      await requireLibraryInPlace(); // An empty folder in its place would look to the service like the real one.
      await writable(profile.rootDir);
      await writable(uploadDir());
    }],
    ['ffmpeg', 'Check OPENCHATCUT_FFMPEG or reinstall ffmpeg-static.', () => run(ffmpegBin(), ['-version'], PROBE)],
    ['ffprobe', 'Check OPENCHATCUT_FFPROBE or reinstall ffprobe.', () => run(ffprobeBin(), ['-version'], PROBE)],
    ['chromium', 'Start occ in its checkout, where the first occ render installs the browser, or set CC_BROWSER_EXECUTABLE.', chromium],
    ['renderer', 'Check CC_REMOTION_BUNDLE or restore the Remotion sources.', async () => {
      if (bundle) {
        await asset(join(bundle, 'index.html'));
        await writable(join(bundle, 'media'));
      } else await asset(join(publicDir, '../remotion/index.ts'));
    }],
    ['fonts', 'Restore the bundled fonts.', () => asset(join(publicDir, 'fonts/Geist-Regular.woff2'))],
    ['whisper', 'Run npm run sync:whisper-cli or set OPENCHATCUT_WHISPER_CLI.', () => run(whisperCliBin(), ['--help'], PROBE)],
    ['models', 'Restore Silero VAD and run npm run sync:mediapipe.', async () => {
      await asset(sileroVadBin());
      for (const file of ['selfie_segmenter.tflite', 'blaze_face_short_range.tflite']) {
        await asset(join(publicDir, 'mediapipe', file));
      }
    }],
    ['speech', SPEECH_HINT, async () => {
      if (!await installedSpeechModel()) throw new Error('missing model');
      await run(whisperVadBin(), ['--help'], PROBE);
    }],
    ['agent', AGENT_HINT, async () => {
      const keys = loadProviderKeys(); // Not in the settings yet if this is "occ doctor".
      if (!configuredProviders((name) => keys[name] ?? getKey(name as KeyName)).length) throw new Error('missing key');
    }],
    ['yt-dlp', LINK_HINT, async () => {
      const tool = await currentTool();
      if (!tool) throw new Error('missing program');
      return withWorkFolder(toolFolder(), (folder) => startedVersion(tool.path, folder, AbortSignal.timeout(PROBE.timeout)));
    }],
  ] as const;
  return Promise.all(checks.map(async ([name, hint, check]) => {
    try {
      const version = await check();
      return { name, ok: true, ...(typeof version === 'string' ? { version } : {}) };
    } catch {
      return { name, ok: false, hint, ...(OPTIONAL.includes(name) ? { optional: true } : {}) };
    }
  }));
}

export async function runDoctorCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['data-dir', 'json']);
  if (line.positionals.length) throw new UsageError('doctor takes no positional arguments');
  const checks = await checkRuntime();
  const ok = checks.every(check => check.ok || check.optional);
  if (json) printJson({ ok, checks });
  else for (const check of checks) writeStdout(
    check.ok ? `ok    ${[check.name, check.version].filter(Boolean).join(' ')}` : `${check.optional ? 'warn' : 'fail'}  ${check.name} — ${check.hint}`,
  );
  if (!ok) throw new CliError('Headless runtime checks failed.');
}
