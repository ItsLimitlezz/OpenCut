import type { ProjectDoc } from '../editor/types';

/** The document with every string that names replaced media naming the replacement. */
export function rewriteProjectMediaSrcs(doc: ProjectDoc, replacements: ReadonlyMap<string, string>): ProjectDoc {
  if (replacements.size === 0) return doc;
  const rewritten = structuredClone(doc);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item === 'string') value[index] = replacements.get(item) ?? item;
        else visit(item);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      if (typeof item === 'string') record[key] = replacements.get(item) ?? item;
      else visit(item);
    }
  };
  visit(rewritten);
  return rewritten;
}
