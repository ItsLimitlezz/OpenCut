// For the verifies of the media routes: accounts in memory, and a listener that does with a route what
// the gate of the web editor does. Import ../headless/test-library.ts before this.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { ERROR_STATUS, type JsonObject } from '../headless/contract.ts';
import { toApiError } from '../headless/dispatch.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { uploadDir } from '../media-dir.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import type { Accounts, ProjectRole, WebUser } from './contract.ts';
import { mediaRoutes } from './media-routes.ts';

export const person = (login: string, isAdmin = false): WebUser => ({ id: randomUUID(), login, name: login, isAdmin });

type Grants = Map<string, Map<string, ProjectRole>>;

export function grantsOf(entries: ReadonlyArray<readonly [WebUser, projectId: string, ProjectRole]>): Grants {
  return new Map(entries.map(([user, projectId, role]) => [user.id, new Map([[projectId, role]])]));
}

export function accountsOf(grants: Grants): Accounts {
  const unused = () => { throw new Error('the media routes do not need this'); };
  return {
    sessionFor: unused,
    roleIn: (user, projectId) => (user.isAdmin ? 'owner' : grants.get(user.id)?.get(projectId) ?? null),
    projectsOf: (user) => new Set(grants.get(user.id)?.keys()),
    peopleOf: unused,
    grantCreated: unused,
    checkPassword: unused,
    userOfKey: unused,
    personOf: unused,
    forgetProject: unused,
    close: unused,
  };
}

/** A video of flat colour with a tone, in the media library. */
export function putVideo(name: string, { size = '320x180', seconds = 1, options = [] }: { size?: string; seconds?: number; options?: string[] } = {}): string {
  mkdirSync(uploadDir(), { recursive: true });
  const path = join(uploadDir(), name);
  execFileSync(ffmpegBin(), [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${seconds}`, '-f', 'lavfi', '-i', `sine=d=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', ...options, path,
  ]);
  return path;
}

const clip = (index: number, fields: JsonObject) => ({
  id: `media-${index}`, track: 'track_v1', name: `Clip ${index}`, startFrame: index * 30, durationInFrames: 30, ...fields,
});

/** Make the project consist of these clips. */
export async function putInProject(projectId: string, clips: readonly JsonObject[]): Promise<ProjectDoc> {
  const doc = (await getStoredEntry(`project:${projectId}`)).value as ProjectDoc;
  const changed = { ...doc, timelines: [{ ...doc.timelines[0]!, items: clips.map((fields, index) => clip(index, fields)) }] };
  await setStoredEntry(`project:${projectId}`, changed);
  return changed as unknown as ProjectDoc;
}

export interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly bytes: Buffer;
  readonly json: () => any;
}

export interface Listener {
  /** `path` is sent as it is, without the corrections that fetch() makes. */
  ask(user: WebUser, method: string, path: string, options?: { body?: object; headers?: Record<string, string> }): Promise<Answer>;
  readonly port: number;
  close(): void;
}

export async function listen(accounts: Accounts, users: readonly WebUser[]): Promise<Listener> {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://editor.test');
      const user = users.find(({ id }) => id === req.headers['x-test-user'])!;
      const policy = mediaRoutes.find(({ methods, path }) => methods.includes(req.method!) && path.test(req.url!.split('?')[0]!));
      if (!policy) return void res.writeHead(403).end('{"error":"no route"}');
      let body: JsonObject | undefined;
      if (policy.json) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        body = JSON.parse(Buffer.concat(chunks).toString()) as JsonObject;
      }
      const call = { req, url, session: { id: 'session', user }, accounts, body };
      await policy.authorize(call);
      await policy.handle!(call, res);
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      const { code, message, details } = toApiError(error, 'media request');
      res.writeHead(ERROR_STATUS[code]).end(JSON.stringify({ ...details, error: message, code }));
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () => { server.close(); server.closeAllConnections(); },
    async ask(user, method, path, { body, headers } = {}) {
      const sending = request({ host: '127.0.0.1', port, method, path, headers: { 'x-test-user': user.id, ...headers }, agent: false });
      sending.end(body && JSON.stringify(body));
      const [res] = await once(sending, 'response');
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      const bytes = Buffer.concat(chunks);
      return { status: res.statusCode, headers: res.headers, bytes, json: () => JSON.parse(bytes.toString()) };
    },
  };
}
