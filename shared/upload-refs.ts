// Which files of the media library a stored value uses. It reads the value as it is, so it
// also works for projects that a newer version wrote and for formats it knows nothing about.
const PREFIX = '/media/uploads/';

/** The name in a source such as `/media/uploads/<name>?v=2`, decoded as the server does; null if there is none. */
function nameIn(source: string): string | null {
  const raw = source.slice(PREFIX.length).split(/[?#]/, 1)[0]!;
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // A plain % in a name that was never encoded.
  }
  return name && !name.startsWith('.') && !/[/\\\p{Cc}]/u.test(name) ? name : null;
}

/**
 * The names of all uploads that `value`, parsed JSON, mentions anywhere: in fields, in keys and inside text.
 * With 'sources' only those that are a whole text of their own. Others can be wrong, for example in code.
 */
export function uploadNamesIn(value: unknown, which: 'all' | 'sources' = 'all'): Set<string> {
  const names = new Set<string>();
  const add = (source: string): boolean => {
    const name = nameIn(source);
    if (name !== null) names.add(name);
    return name !== null;
  };
  const scan = (text: string): void => {
    // A source of its own may have spaces and quotes in its name. Inside other text they end it.
    if (text.startsWith(PREFIX) && add(text)) return;
    if (which === 'sources') return;
    for (const [source] of text.matchAll(/\/media\/uploads\/[^"'`\\/\s?#<>()]+/g)) add(source.replace(/[.,;:!]+$/, ''));
  };
  const values = [value];
  for (const next of values) { // Also reaches what the loop adds.
    if (typeof next === 'string') scan(next);
    else if (next !== null && typeof next === 'object') {
      for (const [key, entry] of Object.entries(next)) {
        scan(key);
        values.push(entry);
      }
    }
  }
  return names;
}
