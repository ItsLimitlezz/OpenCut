// Argument validation shared by every transport, plus the schema fragments that
// keep ids safe to use in file names and store keys.
import Ajv, { type ErrorObject } from 'ajv';
import { ApiError, type JsonObject, type Operation } from './contract.ts';

export const PROJECT_ID_PATTERN = '^[A-Za-z0-9_-]{1,160}$';
export const RECORD_ID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
export const RECORD_ID = new RegExp(RECORD_ID_PATTERN);

export const PROJECT_ID = {
  type: 'string',
  pattern: PROJECT_ID_PATTERN,
  description: 'Project id from list_projects or create_project.',
};

// Not a UUID pattern: older editors made ids such as v_mabc12_x1y2.
export const VERSION_ID = { type: 'string', minLength: 1, maxLength: 200, description: 'Version id from list_versions.' };

export const EXPECTED_REVISION = {
  type: 'string',
  minLength: 1,
  maxLength: 100,
  description: 'Revision this change was made against. If the project has moved on, nothing is written and the call fails with stale_revision.',
};

/** Id of an upload, proposal, job or artifact. */
export function recordId(description: string): JsonObject {
  return { type: 'string', pattern: RECORD_ID_PATTERN, description };
}

/** Of an operation that starts a job. */
export const REQUEST_ID = {
  type: 'string',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  description: 'A new lowercase UUID that becomes the job id. Sending the same request again returns the same job, so it is safe after a lost reply. To repeat a failed job, use another one.',
};

/** Spread into the properties of an operation that returns a list. */
export const PAGE = {
  offset: { type: 'integer', minimum: 0, description: 'Skip this many. Use nextOffset from the previous reply.' },
  limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Most entries to return. Default 100.' },
};

export interface PageArguments {
  readonly offset?: number;
  readonly limit?: number;
}

/** One page, and where the next starts (null on the last page). Takes no more from `all` than that needs. */
export function page<T>(all: Iterable<T>, { offset = 0, limit = 100 }: PageArguments): {
  readonly entries: readonly T[];
  readonly nextOffset: number | null;
} {
  const end = offset + limit;
  const entries: T[] = [];
  let index = 0;
  for (const entry of all) {
    if (index === end) return { entries, nextOffset: end };
    if (index >= offset) entries.push(entry);
    index += 1;
  }
  return { entries, nextOffset: null };
}

const ajv = new Ajv({ allErrors: true, strict: true });

function issueText(issue: ErrorObject): string {
  const where = issue.instancePath || 'arguments';
  const extra = (issue.params as { additionalProperty?: unknown }).additionalProperty;
  return `${where} ${issue.message ?? issue.keyword}${typeof extra === 'string' ? `: "${extra}"` : ''}`;
}

type ArgumentValidator = (args: unknown) => JsonObject;

export function argumentValidator(operation: Pick<Operation, 'name' | 'inputSchema'>): ArgumentValidator {
  const validate = ajv.compile(operation.inputSchema);
  return (args) => {
    if (validate(args)) return args as JsonObject;
    const issues = (validate.errors ?? []).slice(0, 10).map(issueText);
    throw new ApiError('invalid_request', `Invalid arguments for ${operation.name}: ${issues.join('; ')}`, { issues });
  };
}
