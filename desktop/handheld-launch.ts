/** Launchers pass --handheld. Steam marks everything it starts on a Steam Deck (SteamDeck)
 *  and in its controller interface (SteamGamepadUI). */
export function resolveHandheldLaunch(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): { handheld: boolean } {
  return {
    handheld: argv.includes('--handheld') || env.SteamDeck === '1' || env.SteamGamepadUI === '1',
  };
}

/** The same page in handheld mode; the hash keeps the open project. */
export function handheldPageUrl(pageUrl: string): string {
  const url = new URL(pageUrl);
  url.searchParams.set('ui', 'handheld');
  return url.href;
}
