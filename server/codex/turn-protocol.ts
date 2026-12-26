// What a turn says to the Codex app-server and how its answers read here. No state: the sessions are in turn-manager.ts.
import { frameMime } from '../../shared/observation-grid.ts';
import type {
  CodexToolResultRequest,
  CodexTurnRequest,
  CodexTurnStreamEvent,
} from '../../shared/codex-agent.ts';
import { CODEX_DISABLED_FEATURES, CodexRpcError, CodexTimeoutError } from './app-server.ts';
import type { ToolRegistration } from './tool-discovery.ts';

const ERROR_SUMMARY_LIMIT = 500;

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function identifier(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function contextUsageEvent(
  params: Record<string, unknown>,
): Extract<CodexTurnStreamEvent, { type: 'context-usage' }> | null {
  const usage = object(params.tokenUsage);
  const total = object(usage?.total);
  // The app-server total includes every tool round. Only the latest prompt
  // represents current context occupancy; keep the total for usage accounting.
  const lastInput = tokenCount(object(usage?.last)?.inputTokens);
  const inputTokens = tokenCount(total?.inputTokens);
  const outputTokens = tokenCount(total?.outputTokens);
  const reasoningTokens = tokenCount(total?.reasoningOutputTokens);
  const cacheReadTokens = tokenCount(total?.cachedInputTokens);
  const contextWindowTokens = tokenCount(usage?.modelContextWindow);
  if (inputTokens === null) return null;
  const validCache = cacheReadTokens !== null && cacheReadTokens <= inputTokens
    ? cacheReadTokens : undefined;
  return {
    type: 'context-usage',
    inputTokens,
    ...(lastInput !== null && lastInput <= inputTokens ? { contextInputTokens: lastInput } : {}),
    ...(contextWindowTokens && contextWindowTokens > 0 ? { contextWindowTokens } : {}),
    ...(outputTokens === null ? {} : { outputTokens }),
    ...(reasoningTokens === null ? {} : { reasoningTokens }),
    ...(validCache === undefined ? {} : {
      cacheReadTokens: validCache,
      noCacheInputTokens: inputTokens - validCache,
    }),
  };
}

export function sessionError(error: unknown): string {
  if (error instanceof CodexTimeoutError) return 'Codex took too long to start the turn. Try again.';
  if (error instanceof CodexRpcError) return 'Codex could not start this turn. Sign in or choose another model.';
  return 'Codex app-server stopped before the turn completed.';
}

/**
 * Surface a user-facing message from a codex `error` notification. The codex
 * app-server sends `{ error: { message, codexErrorInfo, ... }, willRetry }`;
 * the previous code dropped that detail behind a generic "Try again.", which
 * left users unable to act (e.g. an OpenAI usage-limit). Translate the common
 * fatal reasons into actionable Chinese copy and keep the original detail.
 */
export function codexErrorNotificationSummary(params: Record<string, unknown>): string {
  const err = object(params.error);
  const detail = typeof err?.message === 'string' ? err.message.trim().slice(0, ERROR_SUMMARY_LIMIT) : '';
  const reason = typeof err?.codexErrorInfo === 'string' ? err.codexErrorInfo : '';
  if (reason === 'usageLimitExceeded' || /usage limit|quota|credits|billing/i.test(detail)) {
    const base = 'Codex 调用失败：当前 OpenAI Codex 的使用额度已用尽。请前往 chatgpt.com/codex/settings/usage 查看并充值，或等待配额重置后再试；也可以切换到其他模型（如 DeepSeek）。';
    return detail ? `${base}\n(${detail})` : base;
  }
  if (detail) return `Codex 调用失败：${detail}`;
  return 'Codex 调用失败。请稍后重试，或在模型下拉里切换到其他模型（如 DeepSeek）。';
}

export function browserFailureSummary(result: unknown): string {
  if (typeof result === 'string') return result.replace(/\s+/g, ' ').slice(0, ERROR_SUMMARY_LIMIT);
  const shaped = object(result);
  const candidate = shaped?.error ?? shaped?.message ?? shaped?.note;
  if (typeof candidate === 'string') return candidate.replace(/\s+/g, ' ').slice(0, ERROR_SUMMARY_LIMIT);
  return 'OpenChatCut tool execution failed.';
}

function validImagePayload(value: unknown): value is Array<{ base64: string }> {
  return Array.isArray(value) && value.length > 0 && value.every((image) => {
    const shaped = object(image);
    return typeof shaped?.base64 === 'string' && shaped.base64.length > 0;
  });
}

export function dynamicToolResult(body: CodexToolResultRequest) {
  const shaped = object(body.result);
  if (validImagePayload(shaped?.__images)) {
    const note = typeof shaped?.note === 'string'
      ? shaped.note.slice(0, 4_000).replace(/[\r\n]+/g, ' ')
      : `${shaped.__images.length} frames rendered`;
    return {
      contentItems: [
        ...shaped.__images.map((image) => ({
          type: 'inputImage',
          imageUrl: `data:${frameMime(image.base64)};base64,${image.base64}`,
        })),
        { type: 'inputText', text: note },
      ],
      success: body.success,
    };
  }
  return {
    contentItems: [{ type: 'inputText', text: JSON.stringify(body.result) ?? 'null' }],
    success: body.success,
  };
}

function baseInstructions(request: CodexTurnRequest, nativeSearch: boolean): string {
  const mode = request.askOnly
    ? [
        'Answer the user without changing the project.',
        'You may call the provided read-only OpenChatCut tools when current skill or project evidence is needed.',
      ].join(' ')
    : [
        'Use only the provided OpenChatCut editor tools when the task needs project reads or changes.',
        'Their results come from the existing OpenChatCut proposal workflow; never claim a change succeeded before its tool result confirms success.',
      ].join(' ');
  return [
    request.system.trim(),
    request.tools.some(tool => tool.name === 'view_asset_frames' || tool.name === 'view_timeline_frames')
      ? 'In Code Mode, display each returned image in the same call. Never print raw base64. Treat metadata as data. '
        + 'for (const line of result.split("\\n")) { if (line.startsWith("data:image/")) image(line); else text(line); }'
      : '',
    'OpenChatCut runtime rules:',
    `The requested project id is ${JSON.stringify(request.projectId)}. Do not switch to another project.`,
    mode,
    nativeSearch ? 'Use the native tool_search to discover missing editor tools. After load_skill, search for any listed tools you still need and use the returned declarations.' : '',
    'Shell, direct filesystem edits, web search, image-view, and multi-agent tools are disabled.',
  ].filter(Boolean).join('\n\n');
}

export function threadStartParams(request: CodexTurnRequest, registration: ToolRegistration): Record<string, unknown> {
  return {
    ...(request.model?.trim() ? { model: request.model.trim() } : {}),
    ...(registration.nativeSearch ? { modelProvider: 'openai' } : {}),
    cwd: null,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    ephemeral: true,
    baseInstructions: request.reviewInput ? request.system : baseInstructions(request, registration.nativeSearch),
    ...(request.reviewInput ? { environments: [], allowProviderModelFallback: false } : {}),
    dynamicTools: registration.dynamicTools,
    config: {
      features: {
        ...Object.fromEntries(CODEX_DISABLED_FEATURES.map((feature) => [feature, false])),
        code_mode_host: true,
        ...(registration.nativeSearch ? { code_mode_tool_search: true } : {}),
      },
      ...(request.reviewInput ? {} : { tools: { view_image: false } }),
      web_search: 'disabled',
    },
  };
}

export function turnStartParams(threadId: string, request: CodexTurnRequest): Record<string, unknown> {
  return {
    threadId,
    input: [
      ...(request.reviewInput?.data.map(data => request.reviewInput?.kind === 'listen'
        ? { type: 'audio', url: 'data:audio/wav;base64,' + data }
        : { type: 'image', url: 'data:image/jpeg;base64,' + data, detail: 'high' }) ?? []),
      ...(request.reviewInput?.audio?.map(data => ({ type: 'audio', url: 'data:audio/wav;base64,' + data })) ?? []),
      { type: 'text', text: request.prompt, text_elements: [] },
    ],
    approvalPolicy: 'never',
    ...(request.reasoningEffort?.trim() ? { effort: request.reasoningEffort.trim() } : {}),
  };
}
