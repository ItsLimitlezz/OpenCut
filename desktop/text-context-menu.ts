import { Menu, type BrowserWindow } from 'electron';
import { buildTextContextMenuTemplate } from './context-menu.ts';

export function installTextContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_event, params) => {
    const template = buildTextContextMenuTemplate(params);
    if (!template.length) return;
    Menu.buildFromTemplate(template).popup({ window: win });
  });
}
