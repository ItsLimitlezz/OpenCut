// The people who may use the web editor, in a database of their own. A terminal on the server changes
// it while the service runs, so every question reads it again: what was revoked ends at once.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiError } from '../headless/contract.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { copyDatabase } from '../storage/sqlite-copy.ts';
import type { Accounts, ProjectRole, WebUser } from './contract.ts';
import { hashPassword, verifyPassword } from './passwords.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const INVITATION_MS = 72 * HOUR;
/** A session ends when nobody used it for this long, */
const SESSION_IDLE_MS = 14 * DAY;
/** and in any case after this. */
export const SESSION_MS = 30 * DAY;

const VERSION = 1;
const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  is_admin INTEGER NOT NULL,
  password TEXT,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
) STRICT;
CREATE TABLE grants (
  user_id TEXT NOT NULL REFERENCES users (id),
  project_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  PRIMARY KEY (user_id, project_id)
) STRICT;
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_sha256 TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users (id),
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
) STRICT;
CREATE TABLE invitations (
  user_id TEXT PRIMARY KEY REFERENCES users (id),
  code_sha256 TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;
PRAGMA user_version = ${VERSION};`;

/** They stand in links and commands, so without spaces or capital letters. */
const LOGIN = /^[a-z0-9][a-z0-9._@+-]{0,63}$/;
const NAME = /^(?=.*\S)[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u;

export type AccountState = 'invited' | 'invitation expired' | 'active' | 'disabled';

export interface Account extends WebUser {
  readonly state: AccountState;
  readonly createdAt: number;
  readonly sessions: number;
  readonly projects: ReadonlyArray<{ readonly projectId: string; readonly role: ProjectRole }>;
}

/** The code is shown once. It lets one person choose a password. */
export interface Invitation {
  readonly user: WebUser;
  readonly code: string;
  readonly expiresAt: number;
}

export interface AccountAdmin {
  addUser(request: { readonly login: string; readonly name?: string; readonly isAdmin: boolean }): Invitation;
  listUsers(): Account[];
  /** Also ends the sessions and a pending invitation. */
  disableUser(login: string): WebUser;
  enableUser(login: string): WebUser;
  /** The old password and all sessions end at once. */
  resetPassword(login: string): Invitation;
  grant(login: string, projectId: string, role: ProjectRole): WebUser;
  /** False when there was nothing to take away. */
  revoke(login: string, projectId: string): boolean;
  /** How many there were. */
  revokeSessions(login: string): number;

  /** The token of a new session, or null when the login or the password is wrong. */
  logIn(login: string, password: string): Promise<string | null>;
  logOut(token: string): void;
  /** Whom the code is for, or null when it was used or has expired. */
  invitedUser(code: string): WebUser | null;
  /** Uses the code up. Null when somebody else was faster. */
  acceptInvitation(code: string, password: string): Promise<string | null>;
}

export type AccountStore = Accounts & AccountAdmin;

interface UserRow {
  readonly id: string;
  readonly login: string;
  readonly name: string;
  readonly is_admin: number;
  readonly password: string | null;
  readonly created_at: number;
  readonly disabled_at: number | null;
}

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');
const userOf = ({ id, login, name, is_admin }: UserRow): WebUser => ({ id, login, name, isAdmin: is_admin === 1 });
const normalized = (login: string) => login.trim().toLowerCase();

export function accountsPath(): string {
  return join(runtimeProfile().authDir, 'accounts.sqlite');
}

function openDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // SQLite would make it readable for everybody. Its other files get the mode of this one.
  closeSync(openSync(path, 'a', 0o600));
  try {
    chmodSync(path, 0o600);
  } catch { /* Not every file system has modes. */ }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; BEGIN IMMEDIATE');
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (version > VERSION) throw new ApiError('conflict', 'A newer version of CTD Edit Studio has changed the accounts. Install that version again.');
    if (version === 0) db.exec(SCHEMA);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Whether anybody has an account here. The service makes an empty database as soon as it starts. */
export function hasAccounts(): boolean {
  if (!existsSync(accountsPath())) return false;
  const db = new DatabaseSync(accountsPath());
  try {
    return db.prepare('SELECT 1 FROM users').get() !== undefined;
  } catch {
    return true; // It is damaged. A restore leaves it alone, and does not fail because of it.
  } finally {
    db.close();
  }
}

/** For a backup: the people with their passwords and projects, but no session or link that would work again. */
export async function copyAccounts(destination: string): Promise<void> {
  await copyDatabase(accountsPath(), destination);
  const copy = new DatabaseSync(destination);
  try {
    copy.exec('PRAGMA journal_mode = DELETE; DELETE FROM sessions; DELETE FROM invitations; VACUUM');
  } finally {
    copy.close();
  }
}

export function openAccounts(path = accountsPath()): AccountStore {
  const db = openDatabase(path);

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const selectUser = db.prepare('SELECT * FROM users WHERE login = ?');
  function findUser(login: string): UserRow {
    const user = selectUser.get(normalized(login)) as UserRow | undefined;
    if (!user) throw new ApiError('not_found', `Nobody has the login ${JSON.stringify(login)}. \`occ user list\` shows them all.`);
    return user;
  }

  const deleteSessions = db.prepare('DELETE FROM sessions WHERE user_id = ?');
  const deleteInvitation = db.prepare('DELETE FROM invitations WHERE user_id = ?');

  function invite(user: UserRow): Invitation {
    const code = newSecret();
    const expiresAt = Date.now() + INVITATION_MS;
    db.prepare('INSERT OR REPLACE INTO invitations (user_id, code_sha256, expires_at) VALUES (?, ?, ?)').run(user.id, digest(code), expiresAt);
    return { user: userOf(user), code, expiresAt };
  }

  function startSession(userId: string): string {
    const token = newSecret();
    const now = Date.now();
    db.prepare('DELETE FROM sessions WHERE seen_at <= ? OR created_at <= ?').run(now - SESSION_IDLE_MS, now - SESSION_MS);
    db.prepare('INSERT INTO sessions (id, token_sha256, user_id, created_at, seen_at) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), digest(token), userId, now, now);
    return token;
  }

  const selectSession = db.prepare(`
    SELECT users.*, sessions.id AS session_id, sessions.seen_at FROM sessions JOIN users ON users.id = user_id
    WHERE token_sha256 = ? AND seen_at > ? AND sessions.created_at > ? AND disabled_at IS NULL`);
  const touchSession = db.prepare('UPDATE sessions SET seen_at = ? WHERE id = ?');
  const selectRole = db.prepare(`
    SELECT is_admin, role FROM users LEFT JOIN grants ON user_id = id AND project_id = ?
    WHERE id = ? AND disabled_at IS NULL`);
  const selectProjects = db.prepare('SELECT project_id FROM grants JOIN users ON id = user_id WHERE user_id = ? AND disabled_at IS NULL');
  const selectById = db.prepare('SELECT * FROM users WHERE id = ?');
  const activeUser = (id: string) => {
    const user = selectById.get(id) as UserRow | undefined;
    return user?.disabled_at === null && user.password !== null ? { ...user, password: user.password } : null;
  };
  const selectInvited = db.prepare(`
    SELECT users.* FROM invitations JOIN users ON users.id = user_id WHERE code_sha256 = ? AND expires_at > ?`);

  return {
    sessionFor(token) {
      const now = Date.now();
      const row = selectSession.get(digest(token), now - SESSION_IDLE_MS, now - SESSION_MS) as (UserRow & { session_id: string; seen_at: number }) | undefined;
      if (!row) return null;
      if (row.seen_at < now - HOUR) touchSession.run(now, row.session_id); // Not at every request.
      return { id: row.session_id, user: userOf(row) };
    },
    roleIn({ id }, projectId) {
      const row = selectRole.get(projectId, id) as { is_admin: number; role: ProjectRole | null } | undefined;
      if (!row) return null;
      return row.is_admin === 1 ? 'owner' : row.role;
    },
    projectsOf({ id }) {
      return new Set((selectProjects.all(id) as Array<{ project_id: string }>).map((row) => row.project_id));
    },
    peopleOf(projectId) {
      return (db.prepare('SELECT user_id FROM grants WHERE project_id = ?').all(projectId) as Array<{ user_id: string }>).map((row) => row.user_id);
    },
    grantCreated(userId, projectId) {
      // Never raises a role that somebody already has.
      db.prepare("INSERT INTO grants (user_id, project_id, role) VALUES (?, ?, 'owner') ON CONFLICT DO NOTHING").run(userId, projectId);
    },
    async checkPassword({ id }, password) {
      const stored = activeUser(id)?.password ?? null;
      if (!await verifyPassword(password, stored)) return null;
      // Checking took a moment, in which the account can have been disabled or reset.
      return stored !== null && activeUser(id)?.password === stored ? digest(stored) : null;
    },
    userOfKey({ userId, passwordSha256 }) {
      const user = activeUser(userId);
      return user && digest(user.password) === passwordSha256 ? userOf(user) : null;
    },
    personOf(userId) {
      const user = selectById.get(userId) as UserRow | undefined;
      return user ? { login: user.login, name: user.name } : null;
    },
    forgetProject(projectId) {
      db.prepare('DELETE FROM grants WHERE project_id = ?').run(projectId);
    },
    close() {
      db.close();
    },

    addUser({ login: given, name = given.trim(), isAdmin }) {
      const login = normalized(given);
      if (!LOGIN.test(login)) {
        throw new ApiError('invalid_request', 'A login has up to 64 letters a-z, digits and the characters . _ - @ +, and starts with a letter or a digit.');
      }
      if (!NAME.test(name)) throw new ApiError('invalid_request', 'A name has 1 to 80 visible characters.');
      return transaction(() => {
        if (selectUser.get(login)) {
          throw new ApiError('conflict', `The login ${login} is taken. For a new link for the same person: occ user reset ${login}`);
        }
        if (!isAdmin && !db.prepare('SELECT 1 FROM users').get()) {
          throw new ApiError('invalid_request', 'The first account must be able to use everything. Add --admin.');
        }
        const user: UserRow = { id: randomUUID(), login, name, is_admin: isAdmin ? 1 : 0, password: null, created_at: Date.now(), disabled_at: null };
        db.prepare('INSERT INTO users (id, login, name, is_admin, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(user.id, login, name, user.is_admin, user.created_at);
        return invite(user);
      });
    },
    listUsers() {
      return transaction(() => {
        const now = Date.now();
        const users = db.prepare(`
          SELECT users.*, expires_at, (
            SELECT count(*) FROM sessions WHERE user_id = users.id AND seen_at > ? AND sessions.created_at > ?
          ) AS sessions FROM users LEFT JOIN invitations ON user_id = id ORDER BY login`)
          .all(now - SESSION_IDLE_MS, now - SESSION_MS) as unknown as Array<UserRow & { expires_at: number | null; sessions: number }>;
        const grants = db.prepare('SELECT * FROM grants ORDER BY project_id').all() as Array<{ user_id: string; project_id: string; role: ProjectRole }>;
        const stateOf = (user: (typeof users)[number]): AccountState => {
          if (user.disabled_at !== null) return 'disabled';
          if (user.password !== null) return 'active';
          return user.expires_at !== null && user.expires_at > now ? 'invited' : 'invitation expired';
        };
        return users.map((user) => ({
          ...userOf(user),
          state: stateOf(user),
          createdAt: user.created_at,
          sessions: user.sessions,
          projects: grants.filter((grant) => grant.user_id === user.id).map(({ project_id, role }) => ({ projectId: project_id, role })),
        }));
      });
    },
    disableUser(login) {
      return transaction(() => {
        const user = findUser(login);
        db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(Date.now(), user.id);
        deleteSessions.run(user.id);
        deleteInvitation.run(user.id);
        return userOf(user);
      });
    },
    enableUser(login) {
      return transaction(() => {
        const user = findUser(login);
        db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(user.id);
        return userOf(user);
      });
    },
    resetPassword(login) {
      return transaction(() => {
        const user = findUser(login);
        if (user.disabled_at !== null) throw new ApiError('conflict', `This account is disabled. Enable it first: occ user enable ${user.login}`);
        db.prepare('UPDATE users SET password = NULL WHERE id = ?').run(user.id);
        deleteSessions.run(user.id);
        return invite(user);
      });
    },
    grant(login, projectId, role) {
      return transaction(() => {
        const user = findUser(login);
        if (user.is_admin === 1) throw new ApiError('invalid_request', `${user.login} is an admin and can open every project already.`);
        db.prepare('INSERT OR REPLACE INTO grants (user_id, project_id, role) VALUES (?, ?, ?)').run(user.id, projectId, role);
        return userOf(user);
      });
    },
    revoke(login, projectId) {
      return transaction(() => (
        db.prepare('DELETE FROM grants WHERE user_id = ? AND project_id = ?').run(findUser(login).id, projectId).changes > 0
      ));
    },
    revokeSessions(login) {
      return transaction(() => Number(deleteSessions.run(findUser(login).id).changes));
    },

    async logIn(login, password) {
      const user = selectUser.get(normalized(login)) as UserRow | undefined;
      const stored = user?.disabled_at === null ? user.password : null;
      if (!await verifyPassword(password, stored) || !user) return null;
      return transaction(() => {
        // Checking took a moment, in which the account can have been disabled or reset.
        const now = selectUser.get(user.login) as unknown as UserRow;
        return now.disabled_at === null && now.password === stored ? startSession(user.id) : null;
      });
    },
    logOut(token) {
      db.prepare('DELETE FROM sessions WHERE token_sha256 = ?').run(digest(token));
    },
    invitedUser(code) {
      const user = selectInvited.get(digest(code), Date.now()) as UserRow | undefined;
      return user ? userOf(user) : null;
    },
    async acceptInvitation(code, password) {
      const hash = await hashPassword(password);
      return transaction(() => {
        const user = selectInvited.get(digest(code), Date.now()) as UserRow | undefined;
        if (!user) return null;
        db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, user.id);
        deleteInvitation.run(user.id);
        return startSession(user.id);
      });
    },
  };
}
