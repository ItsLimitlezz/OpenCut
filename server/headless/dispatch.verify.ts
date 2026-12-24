import { contextFor, createTestProject, principal, refused as fails } from './test-library.ts';
import assert from 'node:assert/strict';
import { ApiError, defineOperation, OPERATOR, SCOPES, type ErrorCode, type Operation } from './contract.ts';
import { createDispatcher, toApiError } from './dispatch.ts';
import { OPERATIONS } from './registry.ts';
import { page, PROJECT_ID } from './schema.ts';

const calls: string[] = [];
const operation = (name: string, access: Operation['access'], run = async () => ({})) => defineOperation<{ projectId?: string }>({
  name,
  description: name,
  scope: 'read',
  access,
  mutates: false,
  inputSchema: {
    type: 'object',
    properties: access === 'project' ? { projectId: PROJECT_ID } : {},
    required: access === 'project' ? ['projectId'] : [],
    additionalProperties: false,
  },
  run: async (args) => {
    calls.push(`${name}:${args.projectId ?? ''}`);
    return run();
  },
});
const logged: unknown[][] = [];
console.error = (...line: unknown[]) => { logged.push(line); };

const dispatcher = createDispatcher([
  operation('one_project', 'project'),
  operation('whole_library', 'library'),
  operation('anyone', 'open'),
  operation('refuses', 'open', async () => { throw new ApiError('conflict', 'No.', { why: 'test' }); }),
  operation('breaks', 'open', async () => { throw new Error('/secret/path exploded'); }),
]);
async function refused(name: string, args: unknown, caller = principal(['read']), code: ErrorCode): Promise<ApiError> {
  const before = calls.length;
  const error = await dispatcher.dispatch(name, args, contextFor(caller)).then(() => assert.fail(`${name} should be refused`), (reason: unknown) => reason);
  assert(error instanceof ApiError);
  assert.equal(error.code, code);
  if (code !== 'conflict' && code !== 'internal') assert.equal(calls.length, before, `${name} must not run`);
  return error;
}

const { id } = await createTestProject();
assert.deepEqual(await dispatcher.dispatch('one_project', { projectId: id }, contextFor(principal(['read']))), {});
assert.deepEqual(await dispatcher.dispatch('one_project', { projectId: id }, contextFor(principal(['read'], id))), {});
await refused('missing', {}, undefined, 'not_found');
await refused('one_project', { projectId: id }, principal(SCOPES.filter((scope) => scope !== 'read')), 'forbidden');
await refused('one_project', {}, undefined, 'invalid_request');
await refused('one_project', { projectId: id, extra: 1 }, undefined, 'invalid_request');
await refused('one_project', { projectId: '../x' }, undefined, 'invalid_request');
await refused('one_project', null, undefined, 'invalid_request');
await refused('one_project', { projectId: 'gone' }, undefined, 'not_found');

// A key limited to one project gets the same answer for a real and an invented project.
const { id: other } = await createTestProject('Other');
const limited = principal(['read'], id);
assert.equal(
  (await refused('one_project', { projectId: other }, limited, 'forbidden')).message,
  (await refused('one_project', { projectId: 'gone' }, limited, 'forbidden')).message,
);
await refused('whole_library', {}, limited, 'forbidden');
assert.deepEqual(dispatcher.visibleTo(limited).map((visible) => visible.name), ['one_project', 'anyone', 'refuses', 'breaks']);
assert.deepEqual(dispatcher.visibleTo(principal(['edit'])), []);

// A trashed project is gone for every client.
const { getStoredEntry, setStoredEntry } = await import('../plugins/project-store.ts');
const projects = (await getStoredEntry('projects')).value as Array<{ id: string }>;
await setStoredEntry('projects', projects.map((project) => (project.id === other ? { ...project, deletedAt: Date.now() } : project)));
await refused('one_project', { projectId: other }, undefined, 'not_found');

// The byte routes ask for the same decisions without running an operation.
await dispatcher.authorize(limited, 'read', id);
await fails(dispatcher.authorize(limited, 'upload', id), 'forbidden');
await fails(dispatcher.authorize(limited, 'read', other), 'forbidden');
await fails(dispatcher.authorize(principal(['read']), 'read', other), 'not_found');

// Expected failures pass through; anything else is logged and hidden.
assert.deepEqual((await refused('refuses', {}, undefined, 'conflict')).details, { why: 'test' });
const hidden = await refused('breaks', {}, undefined, 'internal');
assert(!hidden.message.includes('secret'));
assert.equal(logged.length, 1);
assert(String(logged[0]![0]).includes(String(hidden.details?.errorId)));
// Except where the client can do something: wait, or tell whoever runs the server that its disk is full.
for (const [codes, expected] of [
  [{ code: 'ENOSPC' }, 'storage_full'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 13 }, 'storage_full'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 5 }, 'project_busy'],
  [{ code: 'ERR_SQLITE_ERROR', errcode: 1 }, 'internal'],
] as const) {
  const error = Object.assign(new Error('/secret/path'), codes);
  for (const thrown of [error, new Error('The edit failed.', { cause: new Error('/secret', { cause: error }) })]) {
    const answer = toApiError(thrown, 'test');
    assert.equal(answer.code, expected);
    assert.doesNotMatch(answer.message, /secret/);
  }
}
assert.throws(() => createDispatcher([operation('twice', 'open'), operation('twice', 'open')]), /duplicate/);

assert.deepEqual(page([1, 2, 3], { limit: 2 }), { entries: [1, 2], nextOffset: 2 });
assert.deepEqual(page([1, 2, 3], { offset: 2, limit: 2 }), { entries: [3], nextOffset: null });

// The real registry. Reaching outside one project is a decision, so it is listed here.
const NOT_LIMITED_TO_A_PROJECT: Record<string, Operation['access']> = {
  list_projects: 'open',
  create_project: 'library',
  list_media: 'open',
  describe_tools: 'open',
  get_service_status: 'library',
  read_service_log: 'library',
  update_project: 'open',
  import_project_document: 'library',
};
const registered = createDispatcher(OPERATIONS);
assert.deepEqual(registered.visibleTo(OPERATOR), OPERATIONS.filter(({ audience }) => !audience), 'the operator may use everything that is not for the web editor alone');
assert(registered.visibleTo(principal(['edit'])).some(({ name }) => name === 'cancel_job'), 'it also cancels jobs that edit');
for (const entry of OPERATIONS) {
  const schema = entry.inputSchema as { type?: string; additionalProperties?: boolean; properties?: Record<string, { description?: string }>; required?: string[] };
  assert.match(entry.name, /^[a-z]+(?:_[a-z]+)*$/);
  assert(entry.description.length > 20, `${entry.name} needs a description`);
  assert(SCOPES.includes(entry.scope));
  assert.equal(entry.mutates, !/^(?:list|get|read|inspect|describe|render|open|watch)(?:_|$)/.test(entry.name), `${entry.name}: check mutates`);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false, `${entry.name} must refuse unknown arguments`);
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    assert(property.description, `${entry.name}.${name} needs a description`);
  }
  assert.equal(entry.access, NOT_LIMITED_TO_A_PROJECT[entry.name] ?? 'project', `${entry.name}: unexpected access`);
  if (entry.access === 'project') assert(schema.required?.includes('projectId'), `${entry.name} must require projectId`);
}
console.log('headless dispatch.verify: ok');
