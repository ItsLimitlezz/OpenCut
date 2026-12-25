// Request bodies for the JSON and MCP endpoints. Uploads stream and do not use this.
import type { IncomingMessage } from 'node:http';
import { ApiError } from './contract.ts';

const MAX_JSON_BYTES = 1024 * 1024;

export async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new ApiError('unsupported_media_type', 'Send JSON with Content-Type: application/json.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Keeps the socket open when this gives up, so the caller can still send the reply.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new ApiError('payload_too_large', `The request body is larger than ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  try {
    // Fatal, or text in another encoding would be stored with its letters replaced.
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError('invalid_request', 'The request body is not valid JSON in UTF-8.');
  }
}
