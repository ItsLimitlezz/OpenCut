import { getUiMode } from '../handheld/uiMode';
import { hostedPage } from './hostedMode';

/** Folders, native dialogs and other programs on the computer in front of the person. A server has none of them. */
export const onOwnMachine = (): boolean => hostedPage() === null;

/** Whatever spends money or uses the keys of the server: the agent, generation, transcription, analysis. */
export const mayUseProviders = (): boolean => hostedPage()?.user.isAdmin ?? true;

/** The handheld layout fits itself to the screen, so a server offers no size there. */
export const offersSettings = (category: string): boolean => (
  onOwnMachine() || category !== 'interface' || getUiMode() === 'desktop');

/** Downloading from the internet. On a server the server does it, for its admins. */
export const mayImportLinks = (): boolean => hostedPage()?.user.isAdmin ?? true;

/** The project that is open, from the address of the page. */
export function openProjectId(): string {
  const id = /^#\/editor\/([^/?]+)/.exec(globalThis.location?.hash ?? '')?.[1];
  if (!id) throw new Error('Open a project first.');
  return decodeURIComponent(id);
}
