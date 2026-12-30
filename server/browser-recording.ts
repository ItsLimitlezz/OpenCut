// Recognizes a WebM file that a browser wrote while it recorded. ffprobe guesses a frame rate for some of them, if
// the times of the first pictures happen to fit one, and then such a file looks like any other.
import { open } from 'node:fs/promises';

const HEAD_BYTES = 64 * 1024;
const SEGMENT = Buffer.from([0x18, 0x53, 0x80, 0x67]);
const CLUSTER = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
const FRAME_DURATION = Buffer.from([0x23, 0xe3, 0x83]);
/** "Unknown", in one byte and in eight. The recorder cannot go back to write how long the file became. */
const OPEN_SIZES = [Buffer.from([0xff]), Buffer.from([0x01, 255, 255, 255, 255, 255, 255, 255])];

export function startsLikeBrowserRecording(head: Buffer): boolean {
  const segment = head.indexOf(SEGMENT);
  const size = head.subarray(segment + SEGMENT.length);
  if (segment < 0 || !OPEN_SIZES.some((open) => size.subarray(0, open.length).equals(open))) return false;
  const cluster = size.indexOf(CLUSTER);
  return cluster > 0 && !size.subarray(0, cluster).includes(FRAME_DURATION);
}

export async function isBrowserRecording(path: string): Promise<boolean> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return startsLikeBrowserRecording(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}
