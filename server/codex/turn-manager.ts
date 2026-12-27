import { canReadMedia, mediaInstructions, mediaTool } from './media.ts';
import { mediaReply, mediaTarget, openMediaRead } from '../listening/media-delivery.ts';
import { ON_DEMAND_TOOL, registerCodexTools, type ToolRegistration } from './tool-discovery.ts';
import type {
  CodexToolResultRequest,
  CodexTurnRequest,
  CodexTurnStreamEvent,
} from '../../shared/codex-agent.ts';
import { CodexAppServerClient, type CodexNotification, type CodexServerRequest } from './app-server.ts';
import {
  browserFailureSummary, codexErrorNotificationSummary, contextUsageEvent, dynamicToolResult, identifier,
  object, sessionError, threadStartParams, turnStartParams,
} from './turn-protocol.ts';

const THREAD_START_TIMEOUT_MS = 20_000;
const TURN_START_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 3_000;

type StreamSink = (event: CodexTurnStreamEvent) => void;

interface PendingToolCall {
  media?: ReturnType<typeof openMediaRead>;
  readonly request: CodexServerRequest;
  readonly name: string;
  readonly args: unknown;
}

interface TurnSession {
  readonly requestId: string;
  readonly sourceReview: boolean;
  readonly client: CodexAppServerClient;
  namespaces: ReadonlyMap<string, string | null>;
  lazy: ToolRegistration['lazy'];
  readonly emit: StreamSink;
  readonly completion: Promise<void>;
  readonly finish: (event: Extract<CodexTurnStreamEvent, { type: 'done' | 'error' }>) => boolean;
  allowMedia: boolean;
  readonly mediaAbort: AbortController;
  readonly pendingTools: Map<string, PendingToolCall>;
  threadId: string | null;
  turnId: string | null;
  clientAlive: boolean;
  terminal: boolean;
  rejectedToolCalls: number;
}

function createSession(request: CodexTurnRequest, client: CodexAppServerClient, emit: StreamSink): TurnSession {
  const { promise: completion, resolve: resolveCompletion } = Promise.withResolvers<void>();
  let session: TurnSession;
  session = {
    requestId: request.requestId,
    sourceReview: !!request.reviewInput,
    client,
    namespaces: new Map(),
    lazy: new Map(),
    emit,
    completion,
    allowMedia: false,
    mediaAbort: new AbortController(),
    pendingTools: new Map<string, PendingToolCall>(),
    threadId: null,
    turnId: null,
    clientAlive: true,
    terminal: false,
    rejectedToolCalls: 0,
    finish: (event) => {
      if (session.terminal) return false;
      session.terminal = true;
      session.mediaAbort.abort();
      session.emit(event);
      resolveCompletion();
      return true;
    },
  };
  return session;
}

export class CodexTurnManager {
  private readonly sessions = new Map<string, TurnSession>();

  hasRequest(requestId: string): boolean {
    return this.sessions.has(requestId);
  }

  async run(
    client: CodexAppServerClient,
    request: CodexTurnRequest,
    emit: StreamSink,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.sessions.has(request.requestId)) throw new Error('requestId is already active');
    const session = createSession(request, client, emit);
    this.sessions.set(request.requestId, session);
    const subscriptions = this.subscribe(session);
    const onAbort = () => session.finish({ type: 'error', message: 'Codex turn cancelled.' });
    signal.addEventListener('abort', onAbort, { once: true });
    let threadStartAttempted = false;
    try {
      const hasFrames = request.tools.some(tool => tool.name === 'view_asset_frames' || tool.name === 'view_timeline_frames');
      const deferred = request.tools.some(tool => tool.deferLoading && tool.name !== 'ToolSearch');
      const [nativeSearch, allowMedia] = await Promise.all([
        deferred && client.supportsToolSearch(request.model, signal),
        hasFrames && canReadMedia(client, request.model, signal),
      ]);
      if (session.terminal) return;
      session.allowMedia = allowMedia;
      const tools = request.tools.filter(tool => tool.name !== mediaTool.name);
      if (allowMedia) tools.push(mediaTool);
      const registration = registerCodexTools(tools, nativeSearch);
      session.namespaces = registration.namespaces;
      session.lazy = registration.lazy;
      threadStartAttempted = true;
      const instructions = [request.system];
      if (hasFrames) instructions.push(mediaInstructions(session.allowMedia));
      if (registration.lazy.size) {
        instructions.push('Use openchatcut_tool for deferred editor operations. Pass name alone for the schema, then name and arguments to execute. Reuse an already known schema. Never repeat an active export or processing job.');
      }
      const system = instructions.join('\n\n');
      await this.startTurn(session, { ...request, system }, registration, signal);
      await session.completion;
    } catch (error) {
      session.finish({ type: 'error', message: sessionError(error) });
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (threadStartAttempted) await this.cleanup(session, signal.aborted);
      subscriptions.forEach((unsubscribe) => unsubscribe());
      this.sessions.delete(session.requestId);
    }
  }

  settleToolResult(body: CodexToolResultRequest): 'ok' | 'unknown-request' | 'unknown-call' {
    const session = this.sessions.get(body.requestId);
    if (!session || session.terminal) return 'unknown-request';
    const pending = session.pendingTools.get(body.callId);
    if (!pending) return 'unknown-call';
    session.pendingTools.delete(body.callId);
    const media = pending.media?.close();
    const reply = pending.media && body.success
      ? session.allowMedia && media ? mediaReply(media)
        : { success: false, contentItems: [{ type: 'inputText', text: 'Audio unavailable. No sound delivered.' }] }
      : dynamicToolResult(body);
    if (!pending.request.respond(reply)) return 'unknown-call';
    session.emit({
      type: 'tool-end',
      callId: body.callId,
      name: pending.name,
      args: pending.args,
      result: reply.success ? null : browserFailureSummary(body.result),
      success: reply.success,
    });
    return 'ok';
  }

  private subscribe(session: TurnSession): Array<() => void> {
    return [
      session.client.onNotification((notification) => this.notification(session, notification)),
      session.client.onServerRequest((request) => this.serverRequest(session, request)),
      session.client.onExit(() => {
        session.clientAlive = false;
        session.finish({ type: 'error', message: 'Codex app-server stopped before the turn completed.' });
      }),
    ];
  }

  private async startTurn(session: TurnSession, request: CodexTurnRequest, registration: ToolRegistration, signal: AbortSignal): Promise<void> {
    const threadResponse = object(await session.client.request(
      'thread/start',
      threadStartParams(request, registration),
      { timeoutMs: THREAD_START_TIMEOUT_MS, restartOnTimeout: true, signal },
    ));
    session.threadId = identifier(object(threadResponse?.thread)?.id);
    if (!session.threadId) throw new Error('Codex did not return a thread id.');
    if (threadResponse?.model !== request.model) {
      if (session.sourceReview && request.model) throw new Error('Review model mismatch');
      session.allowMedia = false;
    }
    const turnResponse = object(await session.client.request(
      'turn/start',
      turnStartParams(session.threadId, request),
      { timeoutMs: TURN_START_TIMEOUT_MS, restartOnTimeout: true, signal },
    ));
    session.turnId = identifier(object(turnResponse?.turn)?.id) ?? session.turnId;
    if (!session.turnId) throw new Error('Codex did not return a turn id.');
  }

  private notification(session: TurnSession, notification: CodexNotification): void {
    const params = notification.params;
    if (session.terminal || !this.matchesThread(session, params)) return;
    const turn = object(params.turn);
    const turnId = identifier(params.turnId) ?? identifier(turn?.id);
    if (turnId && !session.turnId) session.turnId = turnId;
    if (turnId && session.turnId !== turnId) return;
    if (notification.method === 'model/rerouted') {
      if (session.sourceReview) {
        session.finish({ type: 'error', message: 'Review model changed.' });
        return;
      }
      session.allowMedia = false;
      session.mediaAbort.abort();
    }
    if (notification.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      session.emit({ type: 'text-delta', delta: params.delta });
      return;
    }
    if ((notification.method === 'item/reasoning/summaryTextDelta' || notification.method === 'item/reasoning/textDelta')
      && typeof params.delta === 'string') {
      session.emit({ type: 'thinking-delta', delta: params.delta });
      return;
    }
    if (notification.method === 'thread/tokenUsage/updated') {
      const usage = contextUsageEvent(params);
      if (usage) session.emit(usage);
      return;
    }
    if (notification.method === 'error' && params.willRetry !== true) {
      session.finish({ type: 'error', message: codexErrorNotificationSummary(params) });
      return;
    }
    if (notification.method === 'turn/completed') this.completeTurn(session, turn);
  }

  private matchesThread(session: TurnSession, params: Record<string, unknown>): boolean {
    const threadId = identifier(params.threadId);
    return Boolean(session.threadId && threadId === session.threadId);
  }

  private completeTurn(session: TurnSession, turn: Record<string, unknown> | null): void {
    if (turn?.status === 'completed') session.finish({ type: 'done' });
    else if (turn?.status === 'interrupted') session.finish({ type: 'error', message: 'Codex turn was interrupted.' });
    else session.finish({ type: 'error', message: 'Codex turn failed. Try again.' });
  }

  private serverRequest(session: TurnSession, request: CodexServerRequest): boolean {
    if (request.method !== 'item/tool/call') return false;
    const threadId = identifier(request.params.threadId);
    if (!session.threadId || threadId !== session.threadId) return false;
    if (session.terminal) {
      request.respond({
        contentItems: [{ type: 'inputText', text: 'This Codex turn has already ended.' }],
        success: false,
      });
      return true;
    }
    const turnId = identifier(request.params.turnId);
    if (turnId && !session.turnId) session.turnId = turnId;
    if (!turnId || session.turnId !== turnId) return false;
    const callId = identifier(request.params.callId);
    let name = identifier(request.params.tool);
    let args = request.params.arguments ?? {};
    if (name === ON_DEMAND_TOOL && session.lazy.size) {
      const wrapper = object(args);
      const inner = identifier(wrapper?.name);
      const spec = inner ? session.lazy.get(inner) : undefined;
      if (!spec || !wrapper || !callId || session.pendingTools.has(callId) || request.params.namespace != null
        || Object.keys(wrapper).some(key => key !== 'name' && key !== 'arguments')) {
        name = null;
      } else if (!Object.hasOwn(wrapper, 'arguments')) {
        request.respond({ contentItems: [{ type: 'inputText', text: JSON.stringify(spec) }], success: true });
        return true;
      } else {
        // Re-enter the ordinary call path under the inner name, including media
        // ticket checks, approval, argument validation, ownership and recovery.
        name = object(wrapper.arguments) ? inner : null;
        args = wrapper.arguments ?? {};
      }
    }
    let mediaError: string | undefined;
    let target: ReturnType<typeof mediaTarget> | undefined;
    if (name === mediaTool.name) {
      try {
        if (!session.allowMedia || !object(args)) throw Error('Media unavailable for this model or CLI.');
        target = mediaTarget(object(args)!, session.namespaces);
      } catch (error) {
        mediaError = error instanceof Error ? error.message : 'Invalid media request.';
      }
    } else if (object(args)?.audioReadTicket !== undefined) mediaError = 'Reserved media parameter.';
    if (mediaError || !callId || !name || session.pendingTools.has(callId)
      || session.namespaces.get(name) !== (request.params.namespace ?? null)) {
      const message = mediaError ?? 'This OpenChatCut tool call is unavailable. It was not part of this request (stale tool list, duplicate call, or malformed id). Tell the user to open the project and retry; if it persists, start a new run.'
      session.rejectedToolCalls += 1;
      session.emit({
        type: 'tool-end',
        callId: `rejected:${session.requestId}:${session.rejectedToolCalls}`,
        name: name || 'unknown_tool',
        args: request.params.arguments ?? {},
        result: { error: message },
        success: false,
      });
      request.respond({
        contentItems: [{ type: 'inputText', text: message }],
        success: false,
      });
      return true;
    }
    // Reuse the editor's existing read-only dispatcher, ownership and recovery
    // checks. Only the Codex thread sees the extra listen_media function.
    const media = target && openMediaRead(target.request, session.mediaAbort.signal);
    const tool = target?.name ?? name;
    const input = media ? { ...object(args), audioReadTicket: media.key } : args;
    session.pendingTools.set(callId, { request, name: tool, args: input, media });
    session.emit({ type: 'tool-start', callId, name: tool, args: input });
    return true;
  }

  private async cleanup(session: TurnSession, aborted: boolean): Promise<void> {
    if (!session.clientAlive) {
      session.pendingTools.clear();
      return;
    }
    if (!session.threadId) {
      session.client.restart('Codex turn ended before thread cleanup was possible.');
      return;
    }
    if (aborted && session.turnId) {
      await session.client.request(
        'turn/interrupt',
        { threadId: session.threadId, turnId: session.turnId },
        { timeoutMs: CLEANUP_TIMEOUT_MS },
      ).catch(() => {});
    }
    // Interrupt the old turn before releasing pending callbacks so it cannot
    // interpret a cancelled write as permission to try another tool.
    this.abortPendingTools(session);
    await session.client.request(
      'thread/delete',
      { threadId: session.threadId },
      { timeoutMs: CLEANUP_TIMEOUT_MS, restartOnTimeout: true },
    ).catch(() => {});
  }

  private abortPendingTools(session: TurnSession): void {
    for (const pending of session.pendingTools.values()) {
      pending.request.respond({
        contentItems: [{ type: 'inputText', text: 'OpenChatCut cancelled this tool call.' }],
        success: false,
      });
    }
    session.pendingTools.clear();
  }
}

export const codexTurnManager = new CodexTurnManager();
