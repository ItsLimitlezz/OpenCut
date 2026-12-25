// A route that decides by the body has to read it first. The editor's own routes read it again.
import { IncomingMessage } from 'node:http';
import { ApiError, type JsonObject } from '../headless/contract.ts';

/** As much as the project store takes. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** Undefined without a body. */
export async function readJsonObject(req: IncomingMessage): Promise<{ bytes: Buffer; body: JsonObject | undefined }> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keeps the socket open when this gives up, so the caller can still send the reply.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError('payload_too_large', `The request body is larger than ${MAX_BODY_BYTES} bytes.`);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!size) return { bytes, body: undefined };
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new ApiError('unsupported_media_type', 'Send JSON with Content-Type: application/json.');
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // The check below answers this too.
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError('invalid_request', 'The request body is not a JSON object in UTF-8.');
  }
  return { bytes, body: body as JsonObject };
}

/** The same request once more, for a handler that reads the body itself. */
export function replay(req: IncomingMessage, bytes: Buffer): IncomingMessage {
  const again = new IncomingMessage(req.socket);
  again.method = req.method;
  again.url = req.url;
  again.httpVersion = req.httpVersion;
  again.headers = { ...req.headers, 'content-length': String(bytes.length) };
  delete again.headers['transfer-encoding'];
  again.complete = true; // Or it would count as aborted once it is read, and take the socket with it.
  if (bytes.length) again.push(bytes);
  again.push(null);
  return again;
}
