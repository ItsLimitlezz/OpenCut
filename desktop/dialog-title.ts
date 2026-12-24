import { app } from 'electron';

/** A text for a system dialog or notification: these open outside the page, so they follow the language of the computer. */
export function dialogTitle(zh: string, en: string): string {
  return app.getLocale().toLowerCase().startsWith('zh') ? zh : en;
}
