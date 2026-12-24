// The page in a real browser, for the verifies of the hosted editor. Only this machine exists for the browser.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureBrowser, openBrowser } from '@remotion/renderer';

/** The built page. Building takes most of the time, so a finished build can be given. */
export async function pageBuild(folder: string): Promise<string> {
  if (process.env.HOSTED_PAGE_DIST) return process.env.HOSTED_PAGE_DIST;
  const outDir = join(folder, 'dist');
  const { build } = await import('vite');
  await build({ configFile: 'config/vite.config.ts', logLevel: 'error', build: { outDir, emptyOutDir: true } });
  return outDir;
}

/** Returns a program that starts the browser without a way to the internet. */
export async function offlineBrowser(folder: string): Promise<string> {
  const found = await ensureBrowser({ browserExecutable: process.env.CC_BROWSER_EXECUTABLE || null, logLevel: 'error' });
  assert('path' in found, 'no browser');
  const launcher = join(folder, 'browser.sh');
  await writeFile(launcher, `#!/bin/sh\nexec '${found.path}' --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost' "$@"\n`, { mode: 0o755 });
  return launcher;
}

export async function until(condition: () => Promise<boolean> | boolean, explain: () => Promise<string> | string, seconds = 30): Promise<void> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if (await condition()) return;
  assert.fail(await explain());
}

type Browser = Awaited<ReturnType<typeof openBrowser>>;
type Page = Awaited<ReturnType<Browser['newPage']>>;

/** A browser of its own, with its own cookies and storage. */
export async function openTestBrowser(launcher: string, origin: string, onNewDocument?: () => void) {
  const browser = await openBrowser('chrome', { browserExecutable: launcher, chromiumOptions: { gl: 'swangle' } });
  return {
    close: () => browser.close({ silent: true }),
    async newWindow(): Promise<BrowserWindow> {
      const page = await browser.newPage({
        context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
      });
      await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
      if (onNewDocument) await page.evaluateOnNewDocument(onNewDocument);
      return new BrowserWindow(page, origin);
    },
  };
}

export class BrowserWindow {
  private readonly page: Page;
  private readonly origin: string;
  constructor(page: Page, origin: string) {
    this.page = page;
    this.origin = origin;
  }

  goto(path: string) { return this.page.goto({ url: `${this.origin}${path}`, timeout: 30_000 }); }
  run<Args extends unknown[], Result>(task: (...args: Args) => Result, ...args: Args) {
    return this.page.evaluate(task as never, ...args as unknown as never[]) as Promise<Awaited<Result>>;
  }

  /** Something that only the browser itself can do, in the words of the DevTools protocol. */
  async send<Result>(method: string, params: object = {}): Promise<Result> {
    const client = this.page._client() as unknown as { send(method: string, params: object): Promise<{ value: Result }> };
    return (await client.send(method, params)).value;
  }

  text(): Promise<string> { return this.run(() => document.body.innerText).catch(() => ''); }

  async shows(expected: string | RegExp): Promise<void> {
    await until(async () => {
      const text = await this.text();
      return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
    }, async () => `The page does not show ${String(expected)}, but:\n${(await this.text()).slice(0, 2_500)}`);
  }

  /** Whether there is something with this name or these words. */
  offers(words: string): Promise<boolean> {
    return this.run((label) => [...document.querySelectorAll('button, [role=button], input')]
      .some((element) => [element.textContent?.trim(), element.getAttribute('aria-label')].includes(label)), words);
  }

  /** Clicks what a person would, by its words or its name. */
  async click(words: string): Promise<void> {
    await until(() => this.run((label) => {
      const found = [...document.querySelectorAll('button, [role=button], div, span')]
        .filter((element) => [element.textContent?.trim(), element.getAttribute('aria-label'), element.getAttribute('title')].includes(label)).at(-1) as HTMLButtonElement | undefined;
      if (!found || found.disabled) return false;
      found.click();
      return true;
    }, words), async () => `Nothing says ${words}, but:\n${(await this.text()).slice(0, 2_500)}`);
  }

  /** Writes into the first field that fits. */
  async write(selector: string, text: string): Promise<void> {
    await until(() => this.run((wanted) => {
      const field = document.querySelector<HTMLInputElement>(wanted);
      field?.focus();
      return field !== null && document.activeElement === field;
    }, selector), async () => `No ${selector} in:\n${await this.text()}`);
    await this.send('Input.insertText', { text });
  }

  close() { return this.page.close(); }
}
