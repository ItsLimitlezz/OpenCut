// The headless API over HTTP: finds the caller, picks the route, and gives answers and
// failures their form on the wire. What a caller may do is decided in dispatch.ts.
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import appPackage from '../../package.json' with { type: 'json' };
import { lookAtApprovedFolders } from '../approved-folders.ts';
import { purgedProjectIds } from '../external-agent/projects.ts';
import { isClientStreamAbort, serveDiskFile } from '../media-dir.ts';
import { bindRequestAbort, contentDisposition } from '../plugins/export-http.ts';
import { recoverActions, stopActions } from './agent-actions.ts';
import { recoverAgentRuns, stopAgentRuns, tidyAgentRuns } from './agent-runs.ts';
import { openArtifact, recoverArtifacts } from './artifacts.ts';
import { authenticate } from './auth.ts';
import { readJsonBody } from './body.ts';
import { API_PREFIX, ApiError, ERROR_STATUS, type Operation, type Principal, webUserId } from './contract.ts';
import { createDispatcher, toApiError } from './dispatch.ts';
import { startFrames, stopFrames } from './frames.ts';
import { recoverJobs, resumeJobs, stopJobs } from './jobs.ts';
import { removeStaleRenders } from './kinds/export.ts';
import { handleHeadlessMcp } from './mcp.ts';
import { recoverImports, stopImports } from './media-import.ts';
import { startPreviews, stopPreviews } from './previews.ts';
import { recoverProposals } from './proposals.ts';
import { finishPurges } from './purge.ts';
import { removeRecordsOf, removeUnfinishedRecords } from './records.ts';
import { OPERATIONS } from './registry.ts';
import { PROJECT_ID_PATTERN, RECORD_ID_PATTERN } from './schema.ts';
import { claimLibrary } from './service-lock.ts';
import { installServiceLog } from './service-log.ts';
import { releaseInterruptedEdits } from './transaction.ts';
import { appendUpload, recoverUploads, removeExpiredUploads } from './uploads.ts';

/** Finds out who sent a request, and once its arguments are known, for which project. */
export type Identify = (req: IncomingMessage, projectId?: string) => Principal | null | Promise<Principal | null>;

export interface HeadlessApi {
  /** Claim the library, then tidy up after an earlier run and go on with its jobs. Call before answering requests. */
  start(): Promise<void>;
  /**
   * Answer one request under API_PREFIX. Never rejects. The callers of the web editor are not known by
   * a key, and `onCreated` hears of the projects that they make.
   */
  handle(req: IncomingMessage, res: ServerResponse, identify?: Identify, onCreated?: (projectId: string) => void): Promise<void>;
  close(): Promise<void>;
}

/** Matches the raw path: no id needs percent-encoding, so an encoded one is not an id. */
function bytesRoute(kind: string): RegExp {
  const [projectId, recordId] = [PROJECT_ID_PATTERN, RECORD_ID_PATTERN].map((pattern) => pattern.slice(1, -1));
  return new RegExp(`^${API_PREFIX}/${kind}/(${projectId})/(${recordId})$`);
}
const UPLOAD_PATH = bytesRoute('uploads');
const ARTIFACT_PATH = bytesRoute('artifacts');

const TIDY_MS = 60 * 60 * 1000;

/** Frees the space of what nobody can reach or use any more. At start and every hour. */
async function tidy(): Promise<void> {
  const failed = (error: unknown) => console.error('[headless] could not look for old files:', error);
  await purgedProjectIds().then(async (purged) => {
    await tidyAgentRuns(purged).catch(failed); // First, because it finds its runs by their records.
    await removeRecordsOf(purged);
    await finishPurges();
  }).catch(failed);
  await removeExpiredUploads().catch(failed);
  await removeStaleRenders();
}

/** Several upload chunks: enough for a client that reads its reply only after sending everything. */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

async function requirePrincipal(identify: Identify, req: IncomingMessage, res: ServerResponse, args?: unknown): Promise<Principal> {
  const { projectId } = Object(args) as { projectId?: unknown };
  const principal = await identify(req, typeof projectId === 'string' ? projectId : undefined);
  if (principal) return principal;
  if (!res.headersSent) res.setHeader('WWW-Authenticate', 'Bearer');
  throw new ApiError('unauthenticated', 'The key is missing, wrong, expired or revoked. Create one on the server with "occ key create".');
}

function requireMethod(req: IncomingMessage, res: ServerResponse, ...allowed: string[]): void {
  if (allowed.includes(req.method ?? '')) return;
  res.setHeader('Allow', allowed.join(', '));
  throw new ApiError('method_not_allowed', `This path only answers ${allowed.join(' and ')}.`);
}

function chunkOffset(query: string): number {
  const offset = /^offset=(0|[1-9]\d{0,14})$/.exec(query)?.[1];
  if (offset === undefined) {
    throw new ApiError('invalid_request', 'Add ?offset=N, the number of bytes the upload already has, and nothing else.');
  }
  return Number(offset);
}

async function reply(req: IncomingMessage, res: ServerResponse, status: number, body: object): Promise<void> {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.write(text);
  // Closing a connection that has unread data resets it, and the client can lose the reply
  // that says what was wrong. end() may close it, so first read what is still coming.
  let discarded = 0;
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      discarded += chunk.length;
      if (discarded > MAX_DISCARDED_BYTES) return void res.destroy();
    }
  } catch {
    // The client hung up.
  }
  res.end();
}

export function createHeadlessApi(operations: readonly Operation[] = OPERATIONS): HeadlessApi {
  const dispatcher = createDispatcher(operations);
  let releaseLibrary: (() => void) | undefined;
  let tidying: NodeJS.Timeout | undefined;
  let endLog: (() => void) | undefined;
  const release = () => {
    endLog?.(); // First, because the next service writes to the same files.
    releaseLibrary?.();
    endLog = releaseLibrary = undefined;
  };

  async function answer(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
    identify: Identify,
    onCreated?: (projectId: string) => void,
  ): Promise<void> {
    // Pipelined behind another request, which may change what this one works on.
    if (!res.socket) await once(res, 'socket', { signal });
    const [path, ...query] = (req.url ?? '').split('?');
    const [, uploadProject, uploadId] = UPLOAD_PATH.exec(path) ?? [];
    const [, artifactProject, artifactId] = ARTIFACT_PATH.exec(path) ?? [];
    const principal = await requirePrincipal(identify, req, res, { projectId: uploadProject ?? artifactProject });

    if (path === `${API_PREFIX}/operations`) {
      requireMethod(req, res, 'GET');
      return reply(req, res, 200, {
        ok: true,
        result: {
          principal,
          version: appPackage.version,
          operations: dispatcher.visibleTo(principal).map(({ name, description, scope, mutates, inputSchema }) => (
            { name, description, scope, mutates, inputSchema }
          )),
        },
      });
    }

    if (path === `${API_PREFIX}/mcp`) {
      requireMethod(req, res, 'POST');
      return handleHeadlessMcp(req, res, { identify: (args) => requirePrincipal(identify, req, res, args), dispatcher, onCreated });
    }

    if (uploadProject && uploadId) {
      requireMethod(req, res, 'PUT');
      await dispatcher.authorize(principal, 'upload', uploadProject);
      if (!/^application\/octet-stream\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
        throw new ApiError('unsupported_media_type', 'Send the bytes with Content-Type: application/octet-stream.');
      }
      const upload = await appendUpload({
        projectId: uploadProject,
        uploadId,
        offset: chunkOffset(query.join('?')),
        // Keeps the connection open for the reply when the chunk is refused halfway.
        body: req.iterator({ destroyOnReturn: false }),
      });
      return reply(req, res, 200, { ok: true, result: { upload } });
    }

    if (artifactProject && artifactId) {
      requireMethod(req, res, 'GET', 'HEAD');
      await dispatcher.authorize(principal, 'read', artifactProject);
      const { artifact, path: file } = await openArtifact(artifactProject, artifactId);
      res.setHeader('ETag', `"${artifact.sha256}"`);
      res.setHeader('Content-Disposition', contentDisposition(artifact.name));
      return serveDiskFile(req, res, file).catch(async (error: unknown) => {
        if (!res.headersSent) ['ETag', 'Content-Disposition'].forEach((name) => res.removeHeader(name));
        await openArtifact(artifactProject, artifactId); // Says so if it was deleted meanwhile.
        throw error;
      });
    }

    const operation = operations.find(({ name }) => path === `${API_PREFIX}/${name}`);
    if (!operation) {
      throw new ApiError('not_found', `Nothing answers at this path. GET ${API_PREFIX}/operations lists what your key may use.`);
    }
    requireMethod(req, res, 'POST');
    const args = await readJsonBody(req, webUserId(principal) ? operation.maxBodyBytes : undefined);
    // Again, because the key may have been revoked while the body was on its way.
    const caller = await requirePrincipal(identify, req, res, args);
    const result = await dispatcher.dispatch(operation.name, args, { principal: caller, signal });
    if (operation.scope === 'create') onCreated?.(String(result.projectId));
    return reply(req, res, 200, { ok: true, result });
  }

  return {
    async start() {
      releaseLibrary = claimLibrary();
      endLog = installServiceLog(`CTD Edit Studio ${appPackage.version}`);
      try {
        await removeUnfinishedRecords();
        await Promise.all([
          lookAtApprovedFolders(), recoverUploads(), recoverImports(), recoverArtifacts(), recoverJobs(), recoverProposals(), releaseInterruptedEdits(), startPreviews(),
        ]);
        startFrames();
        await tidy();
        await recoverActions();
        const resumeAgentRuns = await recoverAgentRuns();
        tidying = setInterval(tidy, TIDY_MS).unref();
        resumeJobs(); // Late, because recovering artifacts removes files that a job is just storing.
        resumeAgentRuns(); // Last, because runs use everything else.
      } catch (error) {
        console.error('[headless] the service could not start:', error);
        release();
        throw error;
      }
    },
    async handle(req, res, identify = authenticate, onCreated) {
      const { signal } = bindRequestAbort(req, res).controller;
      try {
        await answer(req, res, signal, identify, onCreated);
      } catch (error) {
        if (signal.aborted && isClientStreamAbort(error)) return;
        const { code, message, details } = toApiError(error, 'request');
        if (res.headersSent) res.destroy();
        else await reply(req, res, ERROR_STATUS[code], { ok: false, error: { code, message, details } });
      }
    },
    async close() {
      clearInterval(tidying);
      // First, or a run would take the end of what it waits for as an answer.
      await stopAgentRuns();
      await Promise.all([stopJobs(), stopActions(), stopImports(), stopFrames(), stopPreviews()]).finally(release);
    },
  };
}
