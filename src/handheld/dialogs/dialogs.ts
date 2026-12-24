// Dialogs that work with a pad and with touch. While the handheld host is
// mounted they render in the page; without it (the desktop editor) they are the
// browser's own confirm, prompt and alert, exactly as before.

export type DialogRequest =
  | { kind: 'confirm'; text: string; resolve: (ok: boolean) => void }
  | { kind: 'alert'; text: string; resolve: () => void }
  | { kind: 'prompt'; text: string; value: string; resolve: (value: string | null) => void }
  | { kind: 'pick'; text: string; options: readonly PickerOption[]; value: string; resolve: (value: string | null) => void };

export interface PickerOption {
  readonly value: string;
  readonly label: string;
  readonly group?: string;
  readonly disabled?: boolean;
}

type Host = (request: DialogRequest) => void;
let host: Host | null = null;

/** Mounted once by the handheld shell. */
export function registerDialogHost(next: Host): () => void {
  host = next;
  return () => { if (host === next) host = null; };
}

export function confirmDialog(text: string): Promise<boolean> {
  const show = host;
  return show
    ? new Promise((resolve) => show({ kind: 'confirm', text, resolve }))
    : Promise.resolve(window.confirm(text));
}

export function promptDialog(text: string, value = ''): Promise<string | null> {
  const show = host;
  return show
    ? new Promise((resolve) => show({ kind: 'prompt', text, value, resolve }))
    : Promise.resolve(window.prompt(text, value));
}

export function alertDialog(text: string): Promise<void> {
  const show = host;
  if (show) return new Promise((resolve) => show({ kind: 'alert', text, resolve }));
  window.alert(text);
  return Promise.resolve();
}

/** Choose from a list in the page instead of the native drop-down, which a pad cannot reach. */
export function pickOption(text: string, options: readonly PickerOption[], value: string): Promise<string | null> {
  const show = host;
  return show
    ? new Promise((resolve) => show({ kind: 'pick', text, options, value, resolve }))
    : Promise.resolve(null);
}
