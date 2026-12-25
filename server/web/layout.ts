// The layout that somebody asked for with `?ui=`, which src/handheld/uiMode.ts reads. It has to outlive the login.
import type { IncomingMessage } from 'node:http';

export type LayoutQuery = '' | '?ui=handheld' | '?ui=desktop';

function inAddress(address = ''): LayoutQuery {
  const ui = new URLSearchParams(address.split('#')[0]!.split('?')[1]).get('ui');
  return ui === 'handheld' || ui === 'desktop' ? `?ui=${ui}` : '';
}

/** One of three texts, whatever was asked, so that nobody can lead elsewhere with it. The editor opens these pages without it, but its own address has it. */
export const layoutQuery = ({ url, headers }: IncomingMessage): LayoutQuery => inAddress(url) || inAddress(headers.referer);
