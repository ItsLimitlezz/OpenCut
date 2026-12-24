// Questions that an agent run asks the user. The editor shows a form for them. Here they are
// records that wait until somebody answers through the API, also across restarts.
import { isDeepStrictEqual } from 'node:util';
import {
  type AgentRequest, announceChange, assertSameRequest, countPending, requestIdOf, storeRequest, type ToolCall, waitForChange, withdrawRequests,
} from './agent-requests.ts';
import { type Actor, actorOf, ApiError, type JsonObject, type Principal } from './contract.ts';
import { withLock } from './lock.ts';
import { recordStore } from './records.ts';
import { argumentValidator } from './schema.ts';

interface QuestionField {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  /** Default "text". */
  readonly type?: 'single' | 'multi' | 'text';
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label?: string; readonly description?: string }>;
  readonly required?: boolean;
}

export interface QuestionForm {
  readonly prompt?: string;
  readonly fields: readonly QuestionField[];
}

const text = (maxLength: number, description: string) => ({ type: 'string', pattern: '\\S', maxLength, description });

/** Input schema of ask_followup_questions for a run on the server. A model corrects itself by its errors. */
export const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    prompt: text(4000, 'What the user should know before answering.'),
    fields: {
      type: 'array',
      minItems: 1,
      maxItems: 12,
      description: 'The questions.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$', description: 'Names the answer. Different for each question.' },
          label: text(500, 'The question.'),
          description: text(2000, 'More about it.'),
          type: { enum: ['single', 'multi', 'text'], description: 'One option, several options or free text. Default text.' },
          options: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            description: 'For single and multi.',
            items: {
              type: 'object',
              properties: {
                value: text(200, 'What the answer contains.'),
                label: text(500, 'What the user sees. Default: the value.'),
                description: text(2000, 'More about it.'),
              },
              required: ['value'],
              additionalProperties: false,
            },
          },
          required: { type: 'boolean', description: 'The answer must include this one. Default false.' },
        },
        required: ['id', 'label'],
        additionalProperties: false,
      },
    },
  },
  required: ['fields'],
  additionalProperties: false,
} as const;

const validateForm = argumentValidator({ name: 'ask_followup_questions', inputSchema: QUESTION_SCHEMA });

/** By the id of the question: text, an option's value, or several of them. */
export type Answers = Readonly<Record<string, string | readonly string[]>>;

export interface Reply {
  readonly answers?: Answers;
  /** What the user says instead of, or besides, answering the questions one by one. */
  readonly message?: string;
}

export const QUESTION_STATUSES = ['pending', 'answered', 'withdrawn'] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export interface QuestionRecord extends AgentRequest, QuestionForm, Reply {
  readonly status: QuestionStatus;
  readonly answeredAt?: number;
  readonly answeredBy?: Actor;
}

const store = recordStore<QuestionRecord>('questions', (value) => (
  QUESTION_STATUSES.includes(value.status as QuestionStatus) && Number.isFinite(value.createdAt)
    && Array.isArray(value.fields) && [value.runId, value.toolCallId].every((id) => typeof id === 'string')
    ? value as unknown as QuestionRecord
    : null
));

function checkForm(input: JsonObject): QuestionForm {
  const form = validateForm(input) as unknown as QuestionForm;
  if (new Set(form.fields.map(({ id }) => id)).size < form.fields.length) {
    throw new ApiError('invalid_request', 'Two questions have the same id. Give each its own.');
  }
  for (const { id, type = 'text', options } of form.fields) {
    if ((type === 'text') === (options === undefined)) continue;
    throw new ApiError('invalid_request', options
      ? `"${id}" has options, so its type must be "single" or "multi".`
      : `"${id}" is a choice and needs options. Use the type "text" for a free answer.`);
  }
  return form;
}

/** The problem with an answer, for the person who gave it. */
function problemWith({ id, type = 'text', options = [] }: QuestionField, answer: string | readonly string[]): string | undefined {
  if (type === 'text') return typeof answer === 'string' ? undefined : `"${id}" takes one text, not a list.`;
  if ((type === 'multi') !== Array.isArray(answer)) return `"${id}" takes ${type === 'multi' ? 'a list of its options' : 'one of its options'}.`;
  const unknown = [answer].flat().find((value) => !options.some((option) => option.value === value));
  return unknown === undefined
    ? undefined
    : `"${id}" has no option ${JSON.stringify(unknown)}. Choose from ${options.map(({ value }) => JSON.stringify(value)).join(', ')}, or say it in message.`;
}

function checkReply({ fields }: QuestionForm, { answers = {}, message }: Reply): void {
  const unknown = Object.keys(answers).find((id) => !fields.some((field) => field.id === id));
  const missing = fields.find(({ id, required }) => required && !Object.hasOwn(answers, id));
  const problem = unknown !== undefined ? `There is no question "${unknown}". Read them with list_questions.`
    : !Object.keys(answers).length && message === undefined ? 'Give at least one answer or a message.'
      // Whoever cannot answer can say so.
      : missing && message === undefined ? `"${missing.id}" needs an answer. If you cannot give one, say so in message.`
        : fields.map((field) => (Object.hasOwn(answers, field.id) ? problemWith(field, answers[field.id]!) : undefined)).find(Boolean);
  if (problem) throw new ApiError('invalid_request', problem);
}

async function requireQuestion(projectId: string, id: string): Promise<QuestionRecord> {
  const question = await store.read(projectId, id);
  if (!question) throw new ApiError('not_found', `No question ${id} in this project.`);
  return question;
}

export const countPendingQuestions = (projectIds: readonly string[]) => countPending(store, projectIds);

/** Newest first. */
export function listQuestions(projectId: string): Promise<QuestionRecord[]> {
  return store.list(projectId);
}

/**
 * Store a question that waits for its answer: see waitForAnswer(). `form` is the input of the tool
 * call. Repeating the call returns what it asked before, with the answer if there is one.
 */
export async function askQuestion({ projectId, runId, toolCallId, form, principal }: ToolCall & {
  readonly projectId: string;
  readonly form: JsonObject;
  readonly principal: Principal;
}): Promise<QuestionRecord> {
  const { prompt, fields } = checkForm(form);
  const id = requestIdOf('question', projectId, { runId, toolCallId });
  return withLock(`question:${id}`, async () => {
    const existing = await store.read(projectId, id);
    if (existing) {
      assertSameRequest([existing.prompt, existing.fields], [prompt, fields]);
      return existing;
    }
    const question: QuestionRecord = {
      id, projectId, runId, toolCallId, createdAt: Date.now(), createdBy: actorOf(principal),
      status: 'pending', ...(prompt === undefined ? {} : { prompt }), fields,
    };
    await storeRequest(store, question, ({ status }) => status === 'pending');
    return question;
  });
}

/** The first answer counts. Sending the same one again is fine. */
export function answerQuestion(projectId: string, id: string, { answers, message }: Reply, principal: Principal): Promise<QuestionRecord> {
  return withLock(`question:${id}`, async () => {
    const question = await requireQuestion(projectId, id);
    if (question.status === 'withdrawn') {
      throw new ApiError('conflict', 'The run that asked this has ended, so it no longer needs an answer.');
    }
    if (question.status === 'answered') {
      if (isDeepStrictEqual([question.answers, question.message], [answers, message])) return question;
      throw new ApiError('conflict', 'This question already has another answer.');
    }
    checkReply(question, { answers, message });
    const answered: QuestionRecord = {
      ...question, status: 'answered', answers, message, answeredAt: Date.now(), answeredBy: actorOf(principal),
    };
    await store.write(answered);
    announceChange(id);
    return answered;
  });
}

/** Call when a run has ended for good: its questions need no answer any more. */
export function withdrawQuestions(projectId: string, runId: string): Promise<void> {
  return withdrawRequests('question', store, projectId, runId);
}

/** Resolves once somebody has answered, or the question was withdrawn. */
export function waitForAnswer(projectId: string, id: string, signal: AbortSignal): Promise<QuestionRecord> {
  return waitForChange(id, () => requireQuestion(projectId, id), ({ status }) => status !== 'pending', signal);
}
