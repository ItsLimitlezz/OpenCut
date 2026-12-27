// The operations as MCP tools. Every POST gets its own server and transport, so
// nothing is kept between requests and a revoked key stops working at once.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { readJsonBody } from './body.ts';
import { ApiError, type JsonObject, type Operation, type Principal, type ResultImage } from './contract.ts';
import { toApiError, type Dispatcher } from './dispatch.ts';

const INSTRUCTIONS = `Edit OpenChatCut video projects on this server. You see only the tools your key may use.

Editing: call read_timeline first, then apply_edit with the revision it returned as expectedRevision. describe_tools lists the edit steps. Every change returns the new revision; use that one for the next change. On stale_revision somebody else changed the project and nothing was written: read the timeline again and redo the edit against what is there now. Never repeat the old edit with only the revision replaced.

Looking: after an edit that changes the picture, call render_frames with the frames it touched and check them before you export.

Files: tools carry no file bytes. Send and fetch them over HTTP on this same server, with the same Authorization header.
- Upload: create_upload, then PUT the file to uploadPath?offset=N in chunks of at most chunkBytes (Content-Type: application/octet-stream), then complete_upload and import_upload.
- Download: get_artifact, then GET its downloadPath.

Exports and transcriptions run in the background: start_export and start_transcription return a job, and get_job with waitSeconds waits for it.`;

const AGENT_INSTRUCTIONS = `

Built-in agent: start_agent_run gives a task to an agent on this server, which edits by itself and costs what its model costs. Follow it with get_agent_run and waitSeconds.
- status "waiting": it needs a decision. list_approvals shows the exact edit or action and its price. Ask your user before you approve anything that costs money or sends something away, then call approve_action or reject_action with the approvalId. Answer its questions with answer_question. An approval that fails with stale_revision can never succeed: reject it with that reason, and the agent does it again.
- status "paused": error says why. continue_agent_run goes on, with a larger budget if that was the reason.
- status "completed": answer says what it did. Check the result with read_timeline and render_frames.`;

const REVIEW_INSTRUCTIONS = `

Review: you cannot change a project, only propose. propose_edit takes the same edits as apply_edit and waits until somebody approves it in the editor, under "Suggested edits". Say in its summary what the edit does and why, and tell your user where to look.`;

const ACCOUNT_INSTRUCTIONS = `

You work for a person who has an account on this server, with at most the rights of that person. You may not know the key in your Authorization header, because your program keeps it for itself. Then ask your user to upload files in the web editor, and to download finished videos there.`;

const MEMBER_INSTRUCTIONS = ` The paid services, the folders and the log of the server are not for you. If something is refused for that reason, tell your user, and do not look for a way around it.`;

/** Only about what this caller sees. */
function instructionsFor({ account }: Principal, operations: readonly Operation[]): string {
  const sees = (name: string) => operations.some((operation) => operation.name === name);
  return [
    INSTRUCTIONS,
    sees('start_agent_run') || sees('approve_action') ? AGENT_INSTRUCTIONS : '',
    sees('propose_edit') && !sees('apply_edit') ? REVIEW_INSTRUCTIONS : '',
    account ? ACCOUNT_INSTRUCTIONS : '',
    account?.operations ? MEMBER_INSTRUCTIONS : '',
  ].join('');
}

function toolResult(result: JsonObject, isError = false): CallToolResult {
  // The text names the images in the order in which they follow it, without their bytes.
  const images = (result.images ?? []) as readonly ResultImage[];
  const value = result.images ? { ...result, images: images.map(({ data: _data, ...image }) => image) } : result;
  return {
    content: [
      { type: 'text', text: JSON.stringify(value) },
      ...images.map(({ data, mediaType }) => ({ type: 'image' as const, data, mimeType: mediaType })),
    ],
    structuredContent: value,
    ...(isError ? { isError } : {}),
  };
}

/** Finds the caller again, for the project that a call names. Access can end while a connection is open. */
export type IdentifyCall = (args?: unknown) => Promise<Principal>;

export interface McpParts {
  readonly identify: IdentifyCall;
  readonly dispatcher: Dispatcher;
  /** Hears of the projects that a caller makes. */
  readonly onCreated?: (projectId: string) => void;
}

function createServer(principal: Principal, { identify, dispatcher, onCreated }: McpParts): Server {
  const operations = dispatcher.visibleTo(principal);
  const server = new Server(
    { name: 'openchatcut-headless', version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: instructionsFor(principal, operations) },
  );
  // The SDK sends no reply to a cancelled request. In a batch that holds both the
  // request and its cancellation, the HTTP response would then never end.
  server.removeNotificationHandler('notifications/cancelled');
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: operations.map(({ name, description, inputSchema, mutates }) => ({
      name,
      description,
      inputSchema: inputSchema as Tool['inputSchema'],
      annotations: { readOnlyHint: !mutates },
    })),
  }));
  // Only the method is matched here. The SDK then checks the rest itself and answers
  // InvalidParams; given the full schema it would answer InternalError.
  server.setRequestHandler(CallToolRequestSchema.pick({ method: true }).loose(), async (request, { signal }) => {
    const { name, arguments: args = {} } = CallToolRequestSchema.parse(request).params;
    try {
      const result = await dispatcher.dispatch(name, args, { principal: await identify(args), signal });
      if (operations.find((operation) => operation.name === name)?.scope === 'create') onCreated?.(String(result.projectId));
      return toolResult(result);
    } catch (reason) {
      const { code, message, details } = toApiError(reason, name);
      // MCP wants a protocol error for a tool that does not exist. A tool this key may
      // not use stays a tool result, because its message says which scope is missing.
      if (code === 'not_found' && !operations.some((operation) => operation.name === name)) {
        throw new McpError(ErrorCode.InvalidParams, message);
      }
      return toolResult({ error: { code, message, ...(details ? { details } : {}) } }, true);
    }
  });
  return server;
}

/**
 * Answers one POST. Settles when the response is sent or the client is gone.
 * Rejects before answering if the body has the wrong media type or is too large, or if
 * `identify` does. That runs once the body is here: a key can be revoked before.
 */
export async function handleHeadlessMcp(
  req: IncomingMessage,
  res: ServerResponse,
  parts: McpParts,
): Promise<void> {
  const disconnected = new Promise<void>((resolve) => { res.once('close', resolve); });
  const body = await readJsonBody(req).catch((error: unknown) => {
    // The transport answers null with JSON-RPC's own parse error.
    if (error instanceof ApiError && error.code === 'invalid_request') return null;
    throw error;
  });
  const principal = await parts.identify();
  res.setHeader('Cache-Control', 'no-store');
  if (Array.isArray(body)) {
    // The SDK pairs answers with calls by id: of two calls with one id it would run both,
    // answer one and abort the other.
    const ids = body.map((message) => message?.id).filter((id) => id !== undefined);
    if (body.length === 0 || new Set(ids).size < ids.length) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: ErrorCode.InvalidRequest, message: 'A batch needs at least one message, and every request its own id.' },
      }));
      return;
    }
  }
  const server = createServer(principal, parts);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    // Without a client the transport never settles. Closing the server aborts running calls.
    await Promise.race([transport.handleRequest(req, res, body), disconnected]);
  } finally {
    await server.close();
  }
}
