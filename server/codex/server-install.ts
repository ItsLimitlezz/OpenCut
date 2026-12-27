import { folderFrom, serverProgram } from '../server-programs/install.ts';

export const codexFolder = folderFrom('OPENCHATCUT_CODEX_DIR');

/** People sign in on the page with the device code of Codex, so this one needs no command for a terminal. */
export const codexOnServer = serverProgram({ npmPackage: '@openai/codex', needsScripts: false, folder: codexFolder });
