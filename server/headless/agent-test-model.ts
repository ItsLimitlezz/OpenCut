// Scripted models for the verifies of headless runs.
import type { LanguageModelV4Content, LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';
import { MockLanguageModelV4 } from 'ai/test';
import type { LlmProvider, OpenAiApiMode } from '../../shared/llm-providers.ts';
import { createServerLanguageModel } from '../agent-runs/model.ts';

export const getServerLikeModel = (id: LlmProvider, mode: OpenAiApiMode) => (
  createServerLanguageModel(id, 'model-1', mode, 'http://127.0.0.1:1'));

export function usageOf(
  input: number | undefined,
  output: number | undefined,
  cache: { readonly cacheRead?: number; readonly cacheWrite?: number } = {},
): LanguageModelV4Usage {
  return {
    inputTokens: { total: input, noCache: undefined, cacheRead: cache.cacheRead, cacheWrite: cache.cacheWrite },
    outputTokens: { total: output, text: output, reasoning: undefined },
  };
}

export interface ScriptedAnswer {
  readonly text?: string;
  readonly call?: { readonly name: string; readonly args: object };
  readonly usage?: LanguageModelV4Usage;
  /** Thrown instead of an answer. */
  readonly error?: Error;
  /** After the text the connection fails, or the answer just ends. */
  readonly breakOff?: 'failed' | 'ended';
}

/** Gives one of `answers` per request and fails when there are no more. */
export function mockModel(answers: readonly ScriptedAnswer[]): MockLanguageModelV4 {
  let next = 0;
  const answer = () => {
    const scripted = answers[next];
    if (!scripted) throw new Error(`unexpected model request ${next + 1}`);
    next += 1;
    if (scripted.error) throw scripted.error;
    const reason = scripted.call ? 'tool-calls' as const : 'stop' as const;
    const call = scripted.call
      && { type: 'tool-call' as const, toolCallId: `call-${next}`, toolName: scripted.call.name, input: JSON.stringify(scripted.call.args) };
    return { scripted, call, finishReason: { unified: reason, raw: reason }, usage: scripted.usage ?? usageOf(20, 4) };
  };
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const { scripted, call, ...end } = answer();
      const content: LanguageModelV4Content[] = [
        ...(scripted.text ? [{ type: 'text' as const, text: scripted.text }] : []), ...(call ? [call] : []),
      ];
      return { content, warnings: [], ...end };
    },
    doStream: async () => {
      const { scripted, call, ...end } = answer();
      const parts: LanguageModelV4StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        ...(scripted.text ? [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: scripted.text },
          { type: 'text-end' as const, id: 't' },
        ] : []),
        ...(call ? [call] : []),
      ];
      if (!scripted.breakOff) parts.push({ type: 'finish', ...end });
      return { stream: new ReadableStream<LanguageModelV4StreamPart>({
        pull(controller) {
          const part = parts.shift();
          if (part) controller.enqueue(part);
          else if (scripted.breakOff === 'failed') controller.error(new TypeError('terminated'));
          else controller.close();
        },
      }) };
    },
  });
}
