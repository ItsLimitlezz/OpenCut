// Archives of finished files. Media is compressed already, so it is stored as it is, and it only passes
// through: neither the size of a file nor their number costs memory.
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { makeZip } from 'client-zip';

export interface ZipEntry {
  /** With "/" between folders. */
  readonly name: string;
  readonly content: { readonly file: string } | { readonly text: string };
}

/** Asks for the next entry only when the one before is written, so what made it can go then. */
export async function writeZip(target: string, entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>, onBytes?: (total: number) => void): Promise<void> {
  let total = 0;
  async function* inputs() {
    for await (const { name, content } of entries) {
      const lastModified = new Date();
      yield { name, input: 'text' in content ? content.text : createReadStream(content.file), lastModified };
    }
  }
  const zip = Readable.fromWeb(makeZip(inputs(), { buffersAreUTF8: true }) as unknown as ReadableStream<Uint8Array>);
  await pipeline(
    zip,
    async function* count(source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        total += chunk.byteLength;
        onBytes?.(total);
        yield chunk;
      }
    },
    createWriteStream(target, { mode: 0o600 }),
  );
}
