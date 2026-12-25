// Stands in for the providers of models, pictures and transcripts in browser.verify.ts, in the form of the
// real ones. The model does its one job: a sequence, a picture and a transcript of what is in the timeline.
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';

const STEPS = [
  ['manage_timelines', { action: 'create', name: 'Agent cut', activate: false }],
  ['submit_image', { model: 'gpt-image-2', prompt: 'A harbour at dawn', name: 'Dawn', addToTimeline: false }],
  ['ToolSearch', { query: 'transcribe' }], // Offers the next one, which the model does not get unasked.
  ['transcribe_track', { track: 'V1' }],
] as const;
export const LAST_WORDS = 'The sequence, the picture and the transcript are there.';
export const SPOKEN = ['Welcome', 'aboard'];
/** One orange pixel. */
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mO4k6L6HwAFLQJA2eE1VgAAAABJRU5ErkJggg==';

function answerOf(messages: ReadonlyArray<{ role: string; content?: unknown }>): object {
  const step = STEPS[messages.filter(({ role }) => role === 'tool').length];
  return step
    ? { tool_calls: [{ index: 0, id: `call-${step[0]}`, type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
    : { content: LAST_WORDS };
}

export async function startProvider() {
  /** The paths that were asked for, and what the tools answered. */
  const asked: string[] = [];
  const respond = async (req: IncomingMessage): Promise<object | string> => {
    const body = await text(req);
    asked.push(req.url!);
    if (req.url === '/v1/images/generations') return { created: 1, data: [{ b64_json: PICTURE }] };
    if (req.url === '/speech/v1/audio/transcriptions') {
      return {
        task: 'transcribe', language: 'english', duration: 1, text: SPOKEN.join(' '), x_groq: { id: 'r' },
        words: SPOKEN.map((word, index) => ({ word, start: index / 4, end: (index + 1) / 4 })),
      };
    }
    const { messages } = JSON.parse(body) as { messages: { role: string; content?: unknown }[] };
    asked.push(...messages.filter(({ role }) => role === 'tool').slice(-1).map(({ content }) => String(content)));
    const answer = answerOf(messages);
    const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({
      id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: reason }],
      ...(reason ? { usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } } : {}),
    })}\n\n`;
    return `${chunk(answer, null)}${chunk({}, 'tool_calls' in answer ? 'tool_calls' : 'stop')}data: [DONE]\n\n`;
  };
  const server = createServer(async (req, res) => {
    const answer = await respond(req);
    const isStream = typeof answer === 'string';
    res.writeHead(200, { 'content-type': isStream ? 'text/event-stream' : 'application/json' }).end(isStream ? answer : JSON.stringify(answer));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const settings = {
    LLM_PROVIDER: 'openai', LLM_OPENAI_API_KEY: 'test-key', LLM_OPENAI_BASE_URL: `${origin}/v1`,
    LLM_OPENAI_API_MODE: 'chat', LLM_OPENAI_MODEL: 'model-1',
    IMAGE_API_KEY: 'test-key', IMAGE_BASE_URL: origin, PREFERRED_IMAGE_VENDOR: 'gpt-image-2',
    GROQ_API_KEY: 'test-key', GROQ_BASE_URL: `${origin}/speech/v1`, PREFERRED_TRANSCRIPTION_PROVIDER: 'groq',
  };
  return { asked, settings: Object.entries(settings).map(([name, value]) => `${name}=${value}\n`).join(''), close: () => server.close() };
}
