import './chdir-first.ts';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  screen,
  shell,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from 'electron';
import { buildTextContextMenuTemplate } from './context-menu.ts';
import { startEmbeddedServer } from './embedded-server.ts';
import type { ConfirmSkillExecution } from '../server/plugins/skill-exec.ts';
import { createTransparentMovProxy, importLocalMedia } from '../server/local-media-import.ts';
import {
  createLocalMediaImportHandler,
  LOCAL_MEDIA_IMPORT_CHANNEL,
} from './local-media-bridge.ts';
import { installProjectStoreIpc } from './project-store-ipc.ts';
import { trustedDesktopHandler } from './trusted-ipc.ts';
import { installEditorAuthIpc } from './editor-auth-ipc.ts';
import { installDesktopUpdateIpc } from './update-ipc.ts';
import { supportsDirectDesktopUpdates } from './update-service.ts';
import { installDesktopInferenceIpc } from './native-inference-ipc.ts';
import { detectDesktopHardwareProfile } from './native-hardware-profile.ts';
import { installDirectoryWatchIpc } from './directory-watch-ipc.ts';
import { getKey, setKeys } from '../server/keystore.ts';
import { installAgentImportIpc } from './agent-import-ipc.ts';
import { modelCachePath } from '../shared/model-cache-path.ts';
import { isTranscriptWindowPayload, TRANSCRIPT_WINDOW_CHANNELS, type TranscriptWindowPayload } from '../shared/transcript-window.ts';
import {
  resolveDesktopDevOrigin,
  resolveDesktopPageUrlDecision,
} from './page-origin.ts';
import type { DesktopPageUrlDecision, DesktopPageUrlSurface } from './page-origin.ts';
import { preparePackagedRuntime } from './packaged-runtime.ts';
import {
  describeMissingRuntimeAssets,
  missingRuntimeAssets,
  packagedRuntimeAssetChecks,
  runtimeAssetFailure,
} from './runtime-preflight.ts';
import { ffmpegBin } from '../server/media-binaries.ts';
import { focusExistingWindow } from './single-instance.ts';
import { handheldPageUrl, resolveHandheldLaunch } from './handheld-launch.ts';
import { requestProfileScopedSingleInstanceLock } from './runtime-profile.ts';
import { applyDesktopWindowFrame, desktopWindowFrameOptions } from './window-frame.ts';
import { applyResponsiveWindowScale, DESKTOP_UI_SCALE_MAX, DESKTOP_UI_SCALE_MIN, installResponsiveWindowScale, isHandheldWindow, setHandheldWindow, userUiScaleFor } from './window-scale.ts';
import { migrateUiScaleBase } from './ui-scale-migration.ts';
import { resolveInitialDesktopWindowBounds } from './window-scale.ts';
import {
  createExportDirectoryGrant,
  type ExportDirectoryGrantDescriptor,
} from '../server/export-destinations.ts';
import { resolveExportRevealTarget } from './export-reveal.ts';
import {
  persistExportDirectory,
  resolvePersistedExportDestination,
  restorePersistedExportDirectory,
  validatedDirectory,
  validDesktopExportFilename,
} from './export-directory-state.ts';
import { runDesktopSmokeProbe } from './smoke-probe.ts';
import { exitSmoke, installSmokeWatchdog } from './smoke-lifecycle.ts';
import { runtimeProfile } from '../server/runtime-profile.ts';
import { closeSqliteProjectStore } from '../server/storage/sqlite-store.ts';
import { restartStorage } from './storage-restart-lifecycle.ts';
import { onAcceptedShutdown } from './storage-restart.ts';
import {
  applyWindowsGpuCrashFallback,
  installWindowsGpuCrashRecovery,
  installWindowsRendererRecovery,
} from './window-recovery.ts';

// Electron main process entry. dev mode: esbuild hits desktop-dist/main.mjs,dist/ in the codebase root;
// Packaging form: dist/, resonance-bundle, chrome-headless-shell use extraResources.
// The V8 heap ceiling is raised in desktop/bootstrap.ts, which runs before this bundle loads.
const DIST_DIR = app.isPackaged
  ? join(process.resourcesPath, 'dist')
  : join(fileURLToPath(new URL('..', import.meta.url)), 'dist');
const PRELOAD_PATH = join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs');

// CC_SMOKE=1: No window smoke - start the embedded server, load the page, explore /api/keys, and return the code 0/1 according to the result.
// CC_SMOKE_RENDER=1 adds a true rendering probe (packaged version acceptance: pre-bundled + full browser link included in the package).
const SMOKE = process.env.CC_SMOKE === '1';
const SMOKE_RENDER = process.env.CC_SMOKE_RENDER === '1';
const SMOKE_TIMEOUT_MS = SMOKE_RENDER ? 240_000 : 90_000;
let mainWindow: BrowserWindow | null = null;
let firstLoad: Promise<void> | undefined;
let handheldSwitch: Promise<void> | undefined;
let handheldLaunch = resolveHandheldLaunch(process.argv, process.env).handheld;
let directoryWatchForRestart: ReturnType<typeof installDirectoryWatchIpc> | undefined;

function handOffExternalUrl(decision: DesktopPageUrlDecision): void {
  if (decision.action !== 'open-external') return;
  void shell.openExternal(decision.url).catch((error: unknown) => {
    console.error('[desktop] failed to open external URL:', error);
  });
}

function installDesktopPageGuards(win: BrowserWindow, trustedOrigin: string): void {
  const guardNavigation = (surface: Extract<DesktopPageUrlSurface, 'navigation' | 'redirect'>) => (
    event: { preventDefault(): void },
    requestedUrl: string,
  ): void => {
    const decision = resolveDesktopPageUrlDecision(requestedUrl, trustedOrigin, surface);
    if (decision.action === 'allow') return;
    event.preventDefault();
    handOffExternalUrl(decision);
  };

  win.webContents.on('will-navigate', guardNavigation('navigation'));
  win.webContents.on('will-redirect', guardNavigation('redirect'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    const decision = resolveDesktopPageUrlDecision(url, trustedOrigin, 'popup');
    handOffExternalUrl(decision);
    return { action: 'deny' };
  });
}

function registerDesktopHandlers(trustedOrigin: string): void {
  ipcMain.handle('openchatcut:select-directory', trustedDesktopHandler(trustedOrigin, async (event, requestedPath: unknown) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const requested = typeof requestedPath === 'string' && isAbsolute(requestedPath)
      ? requestedPath
      : app.getPath('videos');
    const options: OpenDialogOptions = {
      title: '选择素材保存目录',
      defaultPath: requested,
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }));
  const exportStatePath = join(app.getPath('userData'), 'export-destination.json');
  let activeExportDirectory: {
    directory: string;
    grant: ExportDirectoryGrantDescriptor;
  } | null = null;
  ipcMain.handle('openchatcut:select-export-directory', trustedDesktopHandler(trustedOrigin, async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: '选择导出目录',
      defaultPath: app.getPath('videos'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    const directory = await validatedDirectory(result.filePaths[0]);
    if (!directory) throw new Error('所选导出目录不可用');
    const grant = createExportDirectoryGrant(directory);
    activeExportDirectory = { directory, grant };
    await persistExportDirectory(exportStatePath, directory, grant.grantId);
    return grant;
  }));
  ipcMain.handle('openchatcut:select-export-file', trustedDesktopHandler(trustedOrigin, async (
    event,
    suggestedFilename: unknown,
  ) => {
    if (!validDesktopExportFilename(suggestedFilename)) {
      throw new Error('invalid export filename');
    }
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options: SaveDialogOptions = {
      title: '选择导出文件',
      defaultPath: join(app.getPath('videos'), suggestedFilename),
    };
    const result = parent
      ? await dialog.showSaveDialog(parent, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    const filename = basename(result.filePath);
    if (!validDesktopExportFilename(filename)) throw new Error('导出文件名无效');
    const directory = await validatedDirectory(dirname(result.filePath));
    if (!directory) throw new Error('所选导出目录不可用');
    const grant = createExportDirectoryGrant(directory);
    activeExportDirectory = { directory, grant };
    await persistExportDirectory(exportStatePath, directory, grant.grantId);
    return { ...grant, label: filename, filename };
  }));
  ipcMain.handle('openchatcut:restore-export-directory', trustedDesktopHandler(trustedOrigin, async () => {
    const restored = await restorePersistedExportDirectory(exportStatePath);
    if (!restored) return null;
    if (activeExportDirectory?.directory === restored.directory) {
      return activeExportDirectory.grant;
    }
    const grant = createExportDirectoryGrant(restored.directory);
    activeExportDirectory = { directory: restored.directory, grant };
    await persistExportDirectory(exportStatePath, restored.directory, grant.grantId, restored.state);
    return grant;
  }));
  ipcMain.handle(
    LOCAL_MEDIA_IMPORT_CHANNEL,
    trustedDesktopHandler(trustedOrigin, createLocalMediaImportHandler(importLocalMedia)),
  );
  ipcMain.handle('openchatcut:transparent-mov-proxy', trustedDesktopHandler(trustedOrigin, async (_event, storedName: unknown) => {
    if (typeof storedName !== 'string') throw new Error('invalid local media name');
    return createTransparentMovProxy(storedName);
  }));
  let transcriptWindow: BrowserWindow | null = null;
  let transcriptPayload: TranscriptWindowPayload | null = null;
  const openTranscriptWindow = (payload: TranscriptWindowPayload): void => {
    transcriptPayload = payload;
    if (transcriptWindow && !transcriptWindow.isDestroyed()) {
      transcriptWindow.webContents.send(TRANSCRIPT_WINDOW_CHANNELS.update, payload);
      transcriptWindow.show();
      transcriptWindow.focus();
      return;
    }
    const win = new BrowserWindow({
      width: 420,
      height: 560,
      minWidth: 300,
      minHeight: 220,
      backgroundColor: '#16161a',
      title: '文字稿',
      show: false,
      webPreferences: {
        preload: PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        // The editor bridge heartbeat is a timer-driven long poll; without
        // this, Electron throttles background windows and the MCP bridge
        // drops offline (connected:false) while the window is minimized.
        backgroundThrottling: false,
      },
    });
    transcriptWindow = win;
    const uninstallRendererRecovery = installWindowsRendererRecovery(win);
    win.once('closed', () => {
      uninstallRendererRecovery();
      if (transcriptWindow === win) {
        transcriptWindow = null;
        transcriptPayload = null;
      }
    });
    installDesktopPageGuards(win, trustedOrigin);
    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed() || !transcriptPayload) return;
      win.webContents.send(TRANSCRIPT_WINDOW_CHANNELS.update, transcriptPayload);
      win.show();
    });
    void win.loadURL(`${trustedOrigin}/?transcript-window=1`);
  };
  // Pull path for the floating window: the did-finish-load push races the
  // page's IPC subscription (React mounts after locale/chunk loads), and a
  // lost push left the window permanently blank — the v0.2.12 Windows smoke
  // caught it as "transcript payload timed out".
  ipcMain.handle(TRANSCRIPT_WINDOW_CHANNELS.request, trustedDesktopHandler(trustedOrigin, () => transcriptPayload));
  ipcMain.handle(TRANSCRIPT_WINDOW_CHANNELS.open, trustedDesktopHandler(trustedOrigin, (_event, value: unknown) => {
    if (!isTranscriptWindowPayload(value)) throw new Error('invalid transcript window payload');
    openTranscriptWindow(value);
  }));
  ipcMain.handle('openchatcut:window-action', trustedDesktopHandler(trustedOrigin, async (event, action: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || typeof action !== 'string') return;
    if (action === 'restart-storage') {
      await restartStorage(app, BrowserWindow.getAllWindows(), directoryWatchForRestart);
    } else if (action === 'close') win.close();
    else if (action === 'minimize') win.minimize();
    else if (action === 'toggle-maximize') {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    } else if (action === 'apply-ui-scale') {
      applyResponsiveWindowScale(win);
    } else if (action === 'enter-handheld' || action === 'leave-handheld') {
      setHandheldWindow(win, action === 'enter-handheld');
    }
  }));
  // Zoom accelerators (issue #85): step the saved UI scale and re-apply.
  ipcMain.handle('openchatcut:zoom-step', trustedDesktopHandler(trustedOrigin, async (event, step: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (step !== 'reset' && (typeof step !== 'number' || step === 0)) throw new Error('invalid zoom step');
    const current = userUiScaleFor(win);
    const next = step === 'reset'
      ? 1
      : Math.min(DESKTOP_UI_SCALE_MAX, Math.max(DESKTOP_UI_SCALE_MIN, Math.round((current + step) * 100) / 100));
    await setKeys({ UI_SCALE: String(next) });
    applyResponsiveWindowScale(win);
    win.webContents.send('openchatcut:ui-scale-changed', next);
  }));
  ipcMain.handle('openchatcut:reveal-export', trustedDesktopHandler(trustedOrigin, async (
    _event,
    destinationId: unknown,
    filename: unknown,
  ) => {
    const target = await resolveExportRevealTarget(
      destinationId,
      filename,
      (identity) => resolvePersistedExportDestination(exportStatePath, identity),
    );
    if (!target) throw new Error('export destination is unavailable');
    if (target.candidate && existsSync(target.candidate)) {
      shell.showItemInFolder(target.candidate);
      return;
    }
    const error = await shell.openPath(target.directory);
    if (error) throw new Error(error);
  }));
}


// Approval comes from the desktop main process, never from the model or request body.
const confirmSkillExecution: ConfirmSkillExecution = async ({ slug, dir, executable, args }) => {
  const parent = mainWindow;
  if (!parent || parent.isDestroyed() || SMOKE) return false;
  const zh = app.getLocale().startsWith('zh');
  const command = [executable, ...args].map(value => JSON.stringify(value)).join(' ');
  const warning = zh
    ? '脚本将以你的权限运行，可以访问本机文件和网络。请仅运行你信任的脚本。'
    : 'This script runs with your permissions and can access files and the network. Only run scripts you trust.';
  const result = await dialog.showMessageBox(parent, {
    type: 'warning',
    message: zh ? `允许技能「${slug}」在本机运行一次？` : `Allow “${slug}” to run once on this computer?`,
    detail: [warning, dir, command].join('\n\n'),
    buttons: zh ? ['取消', '运行一次'] : ['Cancel', 'Run once'],
    defaultId: 0,
    cancelId: 0,
  });
  return result.response === 1 && parent === mainWindow && !parent.isDestroyed();
};

async function boot(): Promise<void> {
  await app.whenReady();
  if (app.isPackaged) {
    const missing = missingRuntimeAssets(packagedRuntimeAssetChecks({
      resourcesPath: process.resourcesPath,
      platform: process.platform,
      ffmpegPath: ffmpegBin(),
    }));
    if (missing.length) console.error(`[desktop] ${describeMissingRuntimeAssets(missing)}`);
    const fatal = runtimeAssetFailure(missing);
    if (fatal) throw new Error(fatal);
    await preparePackagedRuntime({
      resourcesPath: process.resourcesPath,
      userDataPath: app.getPath('userData'),
      version: app.getVersion(),
    });
  }
  const devOrigin = resolveDesktopDevOrigin({
    configuredDevUrl: process.env.CC_DESKTOP_DEV_URL,
    packaged: app.isPackaged,
    smoke: SMOKE,
  });
  const origin = devOrigin ?? (await startEmbeddedServer(DIST_DIR, confirmSkillExecution)).origin;
  registerDesktopHandlers(origin);
  installProjectStoreIpc(origin);
  installEditorAuthIpc(origin);
  installDesktopUpdateIpc(origin, {
    enabled: supportsDirectDesktopUpdates({
      packaged: app.isPackaged,
      smoke: SMOKE,
      platform: process.platform,
    }),
  });
  directoryWatchForRestart = installDirectoryWatchIpc(origin);
  installAgentImportIpc(origin);
  const hardware = await detectDesktopHardwareProfile(app);
  const desktopInference = installDesktopInferenceIpc(
    origin,
    modelCachePath(app.getPath('home')),
    hardware,
  );
  onAcceptedShutdown(app, () => desktopInference.dispose(), (error) => console.error('[desktop] inference shutdown failed:', error));
  console.log(`[desktop] ${devOrigin ? 'live source' : 'embedded server'} at ${origin}`);

  // A UI_SCALE saved before the shipped base changed is rebased once, so the window
  // keeps its size after the update (window-scale.ts explains the base).
  try {
    const rebased = await migrateUiScaleBase({ getKey: (name) => getKey(name as never), setKeys });
    if (rebased) console.log(`[desktop] UI scale rebased: ${rebased.from} → ${rebased.to}`);
  } catch (error) {
    console.warn('[desktop] UI scale rebase skipped:', error);
  }

  const initialBounds = resolveInitialDesktopWindowBounds(screen.getPrimaryDisplay().workArea);
  const win = new BrowserWindow({
    ...initialBounds,
    show: !SMOKE,
    backgroundColor: '#111111',
    title: 'OpenChatCut',
    ...desktopWindowFrameOptions(),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // Same heartbeat reasoning as the transcript window above.
      backgroundThrottling: false,
    },
  });
  applyDesktopWindowFrame(win);
  installResponsiveWindowScale(win);
  const uninstallRendererRecovery = installWindowsRendererRecovery(win);
  mainWindow = win;
  win.once('closed', () => {
    uninstallRendererRecovery();
    mainWindow = null;
  });
  installDesktopPageGuards(win, origin);
  win.webContents.on('context-menu', (_event, params) => {
    const template = buildTextContextMenuTemplate(params);
    if (!template.length) return;
    Menu.buildFromTemplate(template).popup({ window: win });
  });
  if (handheldLaunch) setHandheldWindow(win, true);
  firstLoad = win.loadURL(handheldLaunch ? handheldPageUrl(`${origin}/`) : `${origin}/`);
  await firstLoad;

  if (SMOKE) {
    await runDesktopSmokeProbe(origin, win, SMOKE_RENDER);
    console.log('SMOKE-OK');
    exitSmoke(0);
  }
}

/** A handheld launch while the desktop editor is open reloads the open project in handheld mode. */
async function switchToHandheld(win: BrowserWindow): Promise<void> {
  if (!isHandheldWindow(win)) {
    try {
      // Replacing the first load would reject it, and boot() treats that as a failed start.
      await firstLoad;
      await win.loadURL(handheldPageUrl(win.webContents.getURL()));
    } catch (error) {
      // The page refuses to unload while a save is pending. Leave it as it is.
      console.warn('[desktop] handheld switch skipped:', error);
      return;
    }
  }
  setHandheldWindow(win, true);
}

app.on('window-all-closed', () => app.quit());

onAcceptedShutdown(app, closeSqliteProjectStore, (error) => console.error('[desktop] project store shutdown failed:', error));
const hasSingleInstanceLock = app.hasSingleInstanceLock() || requestProfileScopedSingleInstanceLock(app, runtimeProfile(), { handheld: handheldLaunch });
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  applyWindowsGpuCrashFallback(app);
  installWindowsGpuCrashRecovery(app, () => BrowserWindow.getAllWindows());
  // The second process decides its own mode: only it sees the variables Steam set for it.
  app.on('second-instance', (_event, _argv, _cwd, launch) => {
    const handheld = (launch as { handheld?: boolean } | null)?.handheld === true;
    // Still booting: the window about to open picks the mode up.
    if (!mainWindow) handheldLaunch ||= handheld;
    else {
      focusExistingWindow(mainWindow);
      // A double tap on the launcher must not start a second load that aborts the first.
      if (handheld) handheldSwitch ??= switchToHandheld(mainWindow).finally(() => { handheldSwitch = undefined; });
    }
  });
}

if (SMOKE) {
  installSmokeWatchdog(SMOKE_TIMEOUT_MS);
}

if (hasSingleInstanceLock) {
  boot().catch((err) => {
    const detail = err instanceof Error ? err.message : String(err);
    console.error('[desktop] boot failed:', err instanceof Error ? err.stack ?? err.message : err);
    if (SMOKE) exitSmoke(1);
    else {
      // A packaged double-click has no console: without this the process just
      // disappears and the user has nothing to report (issue #140).
      try {
        dialog.showErrorBox('OpenChatCut 启动失败 / failed to start', detail);
      } catch {
        // A dialog is best effort; the exit below still has to happen.
      }
      app.exit(1);
    }
  });
}
