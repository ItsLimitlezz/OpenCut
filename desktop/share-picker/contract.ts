// What the window "Choose what to share" and the main process agree on.

export const PICKER_CHANNELS = {
  describe: 'share-picker:describe',
  list: 'share-picker:list',
  choose: 'share-picker:choose',
  cancel: 'share-picker:cancel',
} as const;

export interface PickerView {
  readonly lang: string;
  readonly texts: {
    readonly title: string;
    /** Who will see it. */
    readonly note: string;
    readonly searching: string;
    readonly nothing: string;
    readonly screens: string;
    readonly windows: string;
    readonly sound: string;
    readonly share: string;
    readonly cancel: string;
  };
  /** Whether this computer can give its sound away. */
  readonly hasSound: boolean;
}

export interface ShareItem {
  readonly id: string;
  readonly kind: 'screen' | 'window';
  /** The title of a window comes from whatever runs in it: text, and never HTML. */
  readonly title: string;
  /** Data URLs. A window that is minimized has no picture. */
  readonly picture: string | null;
  readonly icon: string | null;
}

export interface SharePickerBridge {
  describe(): Promise<PickerView>;
  list(): Promise<ShareItem[]>;
  choose(id: string, withSound: boolean): void;
  cancel(): void;
}
