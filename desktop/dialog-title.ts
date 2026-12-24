import { app } from 'electron';

/** A title for a system dialog: these open outside the page, so they follow the language of the computer. */
export function dialogTitle(zh: string, en: string): string {
  return app.getLocale().toLowerCase().startsWith('zh') ? zh : en;
}
