// Machine keys: how a remote client proves who it is. One private file per key holds
// what the key may do and a digest of its secret. Every request reads that file again,
// so a revocation from another process works at once.
// There are two kinds. The operator makes keys in a terminal for the address that is reached over SSH.
// People with an account make their own in the web editor, for the address of the web editor. Neither
// kind works at the address of the other.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Ajv from 'ajv';
import { atomicWriteFile } from '../plugins/project-store-durable.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { ApiError, OPERATOR, SCOPES, type Principal, type Scope } from './contract.ts';
import { PROJECT_ID, RECORD_ID } from './schema.ts';

/** A key as an operator sees it. The secret is shown once, when it is issued. */
export interface MachineKey {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly Scope[];
  readonly projectId?: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly revokedAt?: number;
  /** The account that made it in the web editor. Without it the key is for the address over SSH. */
  readonly userId?: string;
}

/** A key that acts for somebody with an account. */
export type WebKey = MachineKey & { readonly userId: string; readonly passwordSha256: string };

export interface MachineKeyRequest {
  readonly name: string;
  readonly scopes: readonly Scope[];
  readonly projectId?: string;
  readonly expiresAt?: number;
  readonly account?: { readonly userId: string; readonly passwordSha256: string };
}

interface KeyRecord extends MachineKey {
  readonly secretSha256: string;
  /** With userId: a digest of the account's stored password at that time. Another password ends the key. */
  readonly passwordSha256?: string;
}

/** The last character of 32 bytes in base64url carries four bits, so only these occur. */
const TOKEN = /^occ1\.([^.]+)\.([\w-]{42}[AEIMQUYcgkosw048])$/;
/** Some letters and symbols are blank too: \p{DI} are the ignorable ones, U+2800 is an empty Braille cell. */
const NAME = /^(?=.*[^\s\p{DI}\u2800])[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u;

/**
 * Closed, so that a restriction this version does not know means no access, not more access. For the same
 * reason a version from before the keys of accounts takes those for damaged, and lets none of them in.
 */
const isRecord = new Ajv({ strict: true }).compile<KeyRecord>({
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    scopes: { type: 'array', items: { type: 'string' } },
    projectId: PROJECT_ID,
    createdAt: { type: 'integer' },
    expiresAt: { type: 'integer' },
    revokedAt: { type: 'integer' },
    secretSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    userId: { type: 'string', pattern: '^[\\w-]{1,100}$' },
    passwordSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
  },
  dependencies: { userId: ['passwordSha256', 'expiresAt'], passwordSha256: ['userId'] },
  required: ['id', 'name', 'scopes', 'createdAt', 'secretSha256'],
  additionalProperties: false,
});

function digest(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

function directory(): string {
  return join(runtimeProfile().authDir, 'machines');
}

function pathOf(id: string): string {
  return join(directory(), `${id}.json`);
}

/** What is wrong with these rights, for the person who asked for them. */
function problemWith({ name, scopes, projectId }: Pick<MachineKeyRequest, 'name' | 'scopes' | 'projectId'>): string | null {
  if (!NAME.test(name)) return 'A key needs a name of 1 to 80 visible characters.';
  if (scopes.length === 0) return `A key needs at least one scope: ${SCOPES.join(', ')}.`;
  const unknown = scopes.find((scope) => !SCOPES.includes(scope));
  if (unknown !== undefined) return `Unknown scope ${JSON.stringify(unknown)}. Choose from ${SCOPES.join(', ')}.`;
  if (new Set(scopes).size !== scopes.length) return 'Name each scope only once.';
  if (projectId !== undefined && scopes.includes('create')) {
    return 'A key limited to one project cannot create projects. Leave out the "create" scope or the project.';
  }
  if (projectId !== undefined && scopes.includes('operate')) {
    return 'The state and the log of the service are about all projects. Leave out the "operate" scope or the project.';
  }
  return null;
}

/** Null when there is no such key; throws when its record cannot be trusted. */
async function readRecord(id: string): Promise<KeyRecord | null> {
  let text: string;
  try {
    text = await readFile(pathOf(id), 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    throw new ApiError('internal', `The record of machine key ${id} cannot be read (${code}).`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  // The id inside must match, or a copied file would give one key the rights of another.
  if (isRecord(value) && value.id === id && problemWith(value) === null) return value;
  throw new ApiError('internal', `The record of machine key ${id} is damaged, so the key gives no access.`);
}

async function readUsableRecord(id: string): Promise<KeyRecord | null> {
  try {
    return await readRecord(id);
  } catch (error) {
    console.error(`[headless] ${(error as Error).message}`);
    return null;
  }
}

async function writeRecord(record: KeyRecord): Promise<void> {
  await mkdir(directory(), { recursive: true, mode: 0o700 });
  // mkdir leaves an existing folder as it is, and one restored from a backup can be open to
  // others. Not every file system has modes; that must not stop a revocation.
  await chmod(directory(), 0o700).catch(() => undefined);
  await atomicWriteFile(pathOf(record.id), JSON.stringify(record), { mode: 0o600 });
}

function withoutDigest({ secretSha256: _digest, passwordSha256: _password, ...key }: KeyRecord): MachineKey {
  return key;
}

export async function issueMachineKey(request: MachineKeyRequest): Promise<{ key: MachineKey; token: string }> {
  const { name, scopes, projectId, expiresAt, account } = request;
  const problem = problemWith(request);
  if (problem !== null) throw new ApiError('invalid_request', problem);
  if (account && expiresAt === undefined) throw new ApiError('invalid_request', 'The key of a person needs an end.');
  const createdAt = Date.now();
  if (expiresAt !== undefined && !(expiresAt > createdAt)) {
    throw new ApiError('invalid_request', 'The key would already have expired. Choose a time in the future.');
  }
  const secret = randomBytes(32).toString('base64url');
  const record: KeyRecord = {
    id: randomUUID(),
    name,
    scopes,
    ...(projectId !== undefined ? { projectId } : {}),
    createdAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    secretSha256: digest(secret).toString('hex'),
    ...(account ? { userId: account.userId, passwordSha256: account.passwordSha256 } : {}),
  };
  await writeRecord(record);
  return { key: withoutDigest(record), token: `occ1.${record.id}.${secret}` };
}

/** Newest first. A damaged record is logged and left out. */
export async function listMachineKeys(): Promise<MachineKey[]> {
  let names: string[];
  try {
    names = await readdir(directory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids = names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -5))
    .filter((id) => RECORD_ID.test(id));
  return (await Promise.all(ids.map(readUsableRecord)))
    .filter((record) => record !== null)
    .map(withoutDigest)
    .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
}

/** Null when there is no such key. Revoking twice is fine. */
export async function revokeMachineKey(id: string): Promise<MachineKey | null> {
  const record = RECORD_ID.test(id) ? await readRecord(id) : null;
  if (!record) return null;
  if (record.revokedAt !== undefined) return withoutDigest(record);
  const revoked = { ...record, revokedAt: Date.now() };
  await writeRecord(revoked);
  return withoutDigest(revoked);
}

/** Neither revoked nor expired. */
export const isUsable = ({ revokedAt, expiresAt }: MachineKey): boolean => (
  revokedAt === undefined && !(expiresAt !== undefined && expiresAt <= Date.now()));

async function readActiveRecord(id: string): Promise<KeyRecord | null> {
  const record = RECORD_ID.test(id) ? await readUsableRecord(id) : null;
  return record && isUsable(record) ? record : null;
}

const principalOf = ({ id, name, scopes, projectId }: KeyRecord): Principal => (
  { id, name, scopes, ...(projectId !== undefined ? { projectId } : {}) }
);

async function recordForToken(token: string): Promise<KeyRecord | null> {
  const [, id = '', secret = ''] = TOKEN.exec(token) ?? [];
  const record = RECORD_ID.test(id) ? await readUsableRecord(id) : null;
  return record && timingSafeEqual(digest(secret), Buffer.from(record.secretSha256, 'hex')) ? record : null;
}

const isWebKey = (record: KeyRecord): record is KeyRecord & WebKey => record.userId !== undefined;

/** At the address over SSH. Null for an unknown, expired, revoked or damaged key, and for one that somebody made in the web editor. */
export async function principalForToken(token: string): Promise<Principal | null> {
  const record = await recordForToken(token);
  return record && isUsable(record) && !isWebKey(record) ? principalOf(record) : null;
}

/** At the address of the web editor. The key can have been revoked or have expired. Null for any other key. */
export async function webKeyForToken(token: string): Promise<WebKey | null> {
  const record = await recordForToken(token);
  return record && isWebKey(record) ? record : null;
}

/** By its id. Null when there is no such key, or when it is one for SSH. */
export async function readWebKey(id: string): Promise<WebKey | null> {
  const record = RECORD_ID.test(id) ? await readUsableRecord(id) : null;
  return record && isWebKey(record) ? record : null;
}

let accountOf: (key: WebKey) => Principal | null = () => null;

/** The web listener knows the accounts and sets this when it starts. Without it their keys may do nothing. */
export function setKeyAccounts(principalOfKey: (key: WebKey) => Principal | null): void {
  accountOf = principalOfKey;
}

const USED_EVERY_MS = 60_000;
/** Beside the record, which must not be written for this: that could undo a revocation of the same moment. */
const usedPathOf = (id: string) => join(directory(), `${id}.used`);
const noted = new Map<string, number>();

/** Remembers that a key was used, to the minute. */
export function noteKeyUse({ id }: MachineKey): void {
  const now = Date.now();
  if (now - (noted.get(id) ?? 0) < USED_EVERY_MS) return;
  noted.set(id, now);
  writeFile(usedPathOf(id), String(now), { mode: 0o600 })
    .catch((error: unknown) => console.error(`[headless] could not note the use of machine key ${id}:`, error));
}

export async function lastUseOf({ id }: MachineKey): Promise<number | undefined> {
  const at = Number(await readFile(usedPathOf(id), 'utf8').catch(() => ''));
  return at > 0 ? at : undefined;
}

/** What a caller of an earlier request may do now, by the id of its principal. For work that goes on without a request. */
export async function activePrincipal(id: string): Promise<Principal | null> {
  if (id === OPERATOR.id) return OPERATOR;
  const record = await readActiveRecord(id);
  if (!record || !isWebKey(record)) return record && principalOf(record);
  try {
    return accountOf(record);
  } catch (error) {
    if (error instanceof ApiError) return null; // The person has lost the project of the key.
    throw error;
  }
}

/** Whether what this caller started may go on. */
export async function isKeyActive(id: string): Promise<boolean> {
  return await activePrincipal(id) !== null;
}

/** Refuses what an agent run asked for if the key that started the run may not do it any more. */
export async function requireKeyOfRun(id: string, ...anyOf: readonly Scope[]): Promise<void> {
  const scopes = (await activePrincipal(id))?.scopes ?? [];
  if (!anyOf.some((scope) => scopes.includes(scope))) {
    throw new ApiError('conflict', 'The key that started this agent run was revoked, has expired or lost its rights, so this can no longer be approved. Reject it.');
  }
}
