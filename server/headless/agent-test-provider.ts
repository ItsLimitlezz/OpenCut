// A model provider on this machine that answers from a script, for the verifies of the built-in agent.
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

export interface ScriptedReply {
  readonly text?: string;
  readonly calls?: ReadonlyArray<{ readonly name: string; readonly args: object }>;
  /** Tokens in and out. */
  readonly usage?: readonly [number, number];
  /** An answer with this status instead. */
  readonly status?: number;
  /** The connection breaks half a second after this, before the answer is complete. */
  readonly broken?: true;
  /** Take the request and never answer. */
  readonly hang?: true;
}

export const API_KEY = 'canary-provider-5f3a1c77';

export interface FakeProvider {
  /** What the next requests are answered with. Without any left, a request is refused for good. */
  readonly script: ScriptedReply[];
  /** The same for runs with this prompt only, so that several can go on at once. */
  readonly scripts: Map<string, ScriptedReply[]>;
  readonly requests: ReadonlyArray<Record<string, any>>;
  /** The settings that make a service use it. */
  readonly settings: Readonly<Record<string, string>>;
  close(): void;
}

/** The task of the run that a request belongs to. */
export const promptOf = ({ messages }: Record<string, any>): string => (
  messages.find((message: { role: string }) => message.role === 'user').content
);

export async function startFakeProvider(): Promise<FakeProvider> {
  const script: ScriptedReply[] = [];
  const scripts = new Map<string, ScriptedReply[]>();
  const requests: Array<Record<string, any>> = [];
  const server = createServer(async (req, res) => {
    const request = await json(req) as Record<string, any>;
    requests.push(request);
    const reply = (scripts.get(promptOf(request)) ?? script).shift() ?? { status: 400 };
    if (reply.hang) return;
    if (req.headers.authorization !== `Bearer ${API_KEY}` || reply.status) {
      res.writeHead(reply.status ?? 401, { 'content-type': 'application/json' }).end('{"error":{"message":"refused"}}');
      return;
    }
    const { text, calls = [], usage: [input, output] = [50, 5] } = reply;
    const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({
      id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: reason }],
      ...(reason ? { usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } } : {}),
    })}\n\n`;
    const toolCalls = calls.map(({ name, args }, index) => (
      { index, id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }
    ));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`${text ? chunk({ content: text }, null) : ''}${calls.length ? chunk({ tool_calls: toolCalls }, null) : ''}`);
    if (reply.broken) return void setTimeout(() => res.destroy(), 500);
    res.end(`${chunk({}, calls.length ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    script,
    scripts,
    requests,
    settings: {
      LLM_OPENROUTER_API_KEY: API_KEY,
      LLM_OPENROUTER_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      LLM_OPENROUTER_MODEL: 'model-1',
      AGENT_MODEL_CAPABILITY_OVERRIDES: JSON.stringify([
        { backend: 'api', provider: 'openrouter', modelId: 'model-1', contextWindowTokens: 60_000, supportsImages: true },
      ]),
    },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

/** What the model was told about the last tool calls, as text. */
export const lastResults = ({ messages }: Record<string, any>): string => JSON.stringify(
  messages.slice(messages.findLastIndex((message: { role: string }) => message.role === 'assistant') + 1),
);
