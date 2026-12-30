// A browser writes a WebM file while it records, so the file never says how long it is. Players then show
// no length and cannot jump. This reads the time of the last block and writes the length into the header.

const ID = {
  ebml: 0x1a45dfa3, segment: 0x18538067, seekHead: 0x114d9b74, info: 0x1549a966, duration: 0x4489,
  cluster: 0x1f43b675, clusterTime: 0xe7, simpleBlock: 0xa3, blockGroup: 0xa0, block: 0xa1, blockDuration: 0x9b,
} as const;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
const MOST_TAIL_BYTES = 128 * 1024 * 1024;
/** What follows the last block if nothing in the file tells how far its blocks are apart. */
const USUAL_GAP = 20;

interface Element { readonly id: number; readonly start: number; readonly body: number; readonly end: number; readonly isOpen: boolean }

/** The element at `start`, or null if the bytes end before it says what it is. */
function elementAt(bytes: Uint8Array, start: number): Element | null {
  const idLength = Math.clz32(bytes[start] ?? 0) - 23;
  if (idLength > 4) return null;
  const sizeAt = start + idLength;
  const sizeLength = Math.clz32(bytes[sizeAt] ?? 0) - 23;
  const body = sizeAt + sizeLength;
  if (sizeLength > 8 || body > bytes.length) return null;
  const id = bytes.subarray(start, sizeAt).reduce((value, byte) => value * 256 + byte, 0);
  const marker = 2 ** (8 - sizeLength);
  const rest = bytes.subarray(sizeAt + 1, body);
  const isOpen = bytes[sizeAt]! === marker * 2 - 1 && rest.every((byte) => byte === 255);
  const size = rest.reduce((value, byte) => value * 256 + byte, bytes[sizeAt]! - marker);
  return { id, start, body, end: isOpen ? bytes.length : body + size, isOpen };
}

const numberIn = (bytes: Uint8Array, { body, end }: Element): number => (
  bytes.subarray(body, end).reduce((value, byte) => value * 256 + byte, 0));

function* childrenOf(bytes: Uint8Array, parent: Pick<Element, 'body' | 'end'>): Generator<Element> {
  for (let at = parent.body; at < Math.min(parent.end, bytes.length);) {
    const element = elementAt(bytes, at);
    if (!element) return;
    yield element;
    at = element.end;
  }
}

/** The time after the last block of the cluster at `start`, in the units of the file. */
function clusterEnd(bytes: Uint8Array, cluster: Element): number | null {
  let time: number | undefined;
  let end: number | null = null;
  const last = new Map<number, { time: number; gap: number }>();
  const add = (block: Element, length?: number) => {
    const track = bytes[block.body];
    const at = block.body + 1;
    if (time === undefined || track === undefined || at + 2 > bytes.length) return;
    const own = time + new DataView(bytes.buffer, bytes.byteOffset + at, 2).getInt16(0);
    const before = last.get(track);
    const gap = length ?? (before && own > before.time ? own - before.time : before?.gap ?? USUAL_GAP);
    last.set(track, { time: own, gap });
  };
  for (const element of childrenOf(bytes, cluster)) {
    if (element.id === ID.clusterTime) time = numberIn(bytes, element);
    else if (element.id === ID.simpleBlock) add(element);
    else if (element.id === ID.blockGroup) {
      const parts = [...childrenOf(bytes, element)];
      const length = parts.find(({ id }) => id === ID.blockDuration);
      const block = parts.find(({ id }) => id === ID.block);
      if (block) add(block, length && numberIn(bytes, length));
    } else if (element.id === ID.cluster) break;
  }
  for (const { time: own, gap } of last.values()) end = Math.max(end ?? 0, own + gap);
  return end;
}

/** Where the last cluster begins that says its time and has blocks. */
function lastClusterEnd(bytes: Uint8Array): number | null {
  for (let at = bytes.length - 12; at >= 0; at -= 1) {
    if (bytes[at] !== 0x1f || bytes[at + 1] !== 0x43 || bytes[at + 2] !== 0xb6 || bytes[at + 3] !== 0x75) continue;
    const cluster = elementAt(bytes, at);
    if (!cluster || bytes[cluster.body] !== ID.clusterTime) continue;
    const end = clusterEnd(bytes, cluster);
    if (end !== null) return end;
  }
  return null;
}

async function readDuration(file: Blob): Promise<number | null> {
  for (let length = TAIL_BYTES; ; length *= 4) {
    const tail = new Uint8Array(await file.slice(Math.max(0, file.size - length)).arrayBuffer());
    const end = lastClusterEnd(tail);
    if (end !== null || length >= Math.min(file.size, MOST_TAIL_BYTES)) return end;
  }
}

/** The place of the description that has no length yet. Null for a file that has one, or whose index a longer header would break. */
function findInfo(head: Uint8Array): Element | null {
  const ebml = elementAt(head, 0);
  const segment = ebml?.id === ID.ebml ? elementAt(head, ebml.end) : null;
  if (segment?.id !== ID.segment || !segment.isOpen) return null;
  for (const element of childrenOf(head, segment)) {
    if (element.id === ID.seekHead || element.id === ID.cluster) return null;
    if (element.id !== ID.info) continue;
    const has = [...childrenOf(head, element)].some(({ id }) => id === ID.duration);
    return has || element.isOpen || element.end > head.length ? null : element;
  }
  return null;
}

/** The description without a length and the length that it needs, in milliseconds. Null if the file needs none. */
async function read(file: Blob): Promise<{ head: Uint8Array; info: Element; duration: number } | null> {
  if (!/^(video|audio)\/webm/.test(file.type)) return null;
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  const info = findInfo(head);
  const duration = info && await readDuration(file);
  return info && duration ? { head, info, duration } : null;
}

/** How much is in a recorded file, in milliseconds. Null if it is not a WebM file that a browser recorded. */
export const recordedLength = async (file: Blob): Promise<number | null> => (await read(file))?.duration ?? null;

/**
 * The recording with its length in the header. Anything that is not a WebM file without one comes back as it is.
 * `atLeast` is how long it should be, in milliseconds, which is also the unit of these files. The last picture
 * of a screen on which nothing moves can be much older than the end, and a slow computer writes the last ones never.
 */
export async function withDuration(file: Blob, atLeast = 0): Promise<Blob> {
  const found = await read(file);
  if (!found) return file;
  const { head, info, duration } = found;
  const content = head.slice(info.body, info.end);
  const added = new Uint8Array(4 + 4 + content.length + 11);
  const view = new DataView(added.buffer);
  view.setUint32(0, ID.info);
  view.setUint32(4, 0x10000000 + content.length + 11);
  added.set(content, 8);
  view.setUint16(8 + content.length, ID.duration);
  view.setUint8(10 + content.length, 0x88);
  view.setFloat64(11 + content.length, Math.max(duration, atLeast));
  return new Blob([file.slice(0, info.start), added, file.slice(info.end)], { type: file.type });
}
