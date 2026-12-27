// A server of projects for the tests of the browser side. It keeps the promises of shared/hosted-editor.ts
// that the session relies on: one writer at a time, a lease that ends, and saves only onto the revision that
// the window knows. `respond` is the same over HTTP, with the uploads and the key-value store beside it.
import { revisionOf } from '../agent/external-edit-session';
import type { ProjectDoc } from '../editor/types';
import { USER_HEADER, type EditorView, type WriterInfo } from '../../shared/hosted-editor';
import { projectIdFromProjectStoreKey } from '../../shared/project-store-validation';
import { HEADLESS_API } from './headlessClient';

export const LEASE_MS = 90_000;

export class ServerError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(code: string, details: Record<string, unknown> = {}) {
    super(`The server says ${code}.`);
    this.code = code;
    this.details = details;
  }
}

interface Project {
  name: string;
  doc: ProjectDoc;
  readonly roles: Map<string, 'owner' | 'editor' | 'viewer'>;
  readonly views: Map<string, EditorView>;
  writer?: { readonly user: string; readonly clientId: string; expiresAt: number };
  epoch: number;
  versions: { readonly id: string; readonly name: string; readonly createdAt: number; readonly automatic: boolean; readonly doc: ProjectDoc }[];
}

type Args = Record<string, unknown>;

export class TestServer {
  readonly projects = new Map<string, Project>();
  /** Names of the calls that changed something, in order. */
  readonly changes: string[] = [];
  /** Projects in the trash. */
  private readonly deleted = new Set<string>();
  private readonly watchers = new Set<() => void>();
  private nextId = 1;
  /** What every person keeps beside the documents. */
  readonly entries = new Map<string, unknown>();
  readonly uploads = new Map<string, { readonly name: string; readonly size: number; bytes: Uint8Array }>();
  /** Requests that would bring what this browser holds, or a document, past the operations. */
  readonly forbidden: string[] = [];

  add(owner: string, name: string, doc: ProjectDoc): string {
    const id = `project-${this.nextId}`;
    this.nextId += 1;
    this.projects.set(id, { name, doc: structuredClone(doc), roles: new Map([[owner, 'owner']]), views: new Map(), epoch: 0, versions: [] });
    return id;
  }

  revision(id: string): string { return revisionOf(this.projects.get(id)!.doc); }

  /** Tells the windows that wait for news. */
  notify(): void { for (const wake of [...this.watchers]) wake(); }

  private project(user: string, id: unknown, needsEdit = false): Project {
    const project = this.projects.get(String(id));
    const role = project?.roles.get(user);
    if (!project || !role) throw new ServerError('not_found', this.deleted.has(String(id)) ? { deleted: true } : {});
    if (needsEdit && role === 'viewer') throw new ServerError('forbidden');
    return project;
  }

  private writerOf(project: Project, user: string): WriterInfo | null {
    const { writer } = project;
    if (!writer || writer.expiresAt <= Date.now()) return null;
    return { name: writer.user, isYou: writer.user === user, clientId: writer.clientId };
  }

  private news(project: Project, user: string) {
    const writer = this.writerOf(project, user);
    return { revision: revisionOf(project.doc), writer, writerEpoch: writer ? project.epoch : -project.epoch };
  }

  private async watch(user: string, args: Args, signal?: AbortSignal) {
    const news = () => this.news(this.project(user, args.projectId), user);
    const isNew = () => news().revision !== args.afterRevision || news().writerEpoch !== args.writerEpoch;
    for (const end = Date.now() + Number(args.waitMs); !isNew() && Date.now() < end;) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.watchers.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, end - Date.now());
        this.watchers.add(wake);
        signal?.addEventListener('abort', wake);
      });
      signal?.throwIfAborted();
    }
    return news();
  }

  private held(user: string, { projectId, clientId, epoch }: Args): Project {
    const project = this.project(user, projectId, true);
    if (this.writerOf(project, user)?.clientId !== clientId || project.epoch !== epoch) throw new ServerError('writer_lost');
    project.writer!.expiresAt = Date.now() + LEASE_MS;
    return project;
  }

  private lease(id: unknown, { epoch, writer }: Project) {
    return { projectId: id, clientId: writer!.clientId, epoch, expiresAt: writer!.expiresAt };
  }

  async run(user: string, name: string, args: Args, signal?: AbortSignal): Promise<unknown> {
    if (name === 'watch_project') return this.watch(user, args, signal);
    const result = this.answer(user, name, args);
    if (!['open_project', 'list_projects', 'renew_writer', 'save_editor_view', 'list_versions', 'read_version_document'].includes(name)) {
      this.changes.push(name);
      this.notify();
    }
    return structuredClone(result);
  }

  private answer(user: string, name: string, args: Args): unknown {
    const { projectId, clientId } = args;
    switch (name) {
      case 'list_projects': return {
        projects: [...this.projects].filter(([, { roles }]) => roles.has(user))
          .map(([id, project]) => ({ id, name: project.name, updatedAt: 1 })),
        nextOffset: null,
      };
      case 'open_project': {
        const project = this.project(user, projectId);
        return {
          doc: project.doc, name: project.name, role: project.roles.get(user), view: project.views.get(user) ?? null,
          revision: revisionOf(project.doc), writer: this.writerOf(project, user),
        };
      }
      case 'import_project_document': {
        const id = this.add(user, String(args.name), args.doc as ProjectDoc);
        return { projectId: id, revision: this.revision(id) };
      }
      case 'update_project': {
        const project = this.project(user, projectId, true);
        if (args.name) project.name = String(args.name);
        if (args.trashed) {
          this.projects.delete(String(projectId));
          this.deleted.add(String(projectId));
        }
        return { updated: true };
      }
      case 'save_editor_view': {
        const { timelineId, frame, zoom } = args;
        this.project(user, projectId).views.set(user, { timelineId, frame, zoom } as EditorView);
        return { saved: true };
      }
      case 'claim_writer': {
        const project = this.project(user, projectId, true);
        const writer = this.writerOf(project, user);
        if (writer && writer.clientId !== clientId && !args.takeover) throw new ServerError('writer_active', { writer });
        const currentRevision = revisionOf(project.doc);
        if (currentRevision !== args.expectedRevision) throw new ServerError('stale_revision', { currentRevision });
        project.epoch += 1;
        project.writer = { user, clientId: String(clientId), expiresAt: Date.now() + LEASE_MS };
        return this.lease(projectId, project);
      }
      case 'renew_writer': return this.lease(projectId, this.held(user, args));
      case 'release_writer': {
        const project = this.held(user, args);
        project.writer = undefined;
        return { released: true };
      }
      case 'save_project': {
        const project = this.held(user, args);
        const currentRevision = revisionOf(project.doc);
        if (currentRevision !== args.expectedRevision) throw new ServerError('stale_revision', { currentRevision });
        project.doc = structuredClone(args.doc as ProjectDoc);
        return { revision: revisionOf(project.doc) };
      }
      case 'save_version': {
        const { doc, versions } = this.project(user, projectId, true);
        const version = { id: `version-${versions.length + 1}`, name: String(args.name), createdAt: Date.now(), automatic: false, doc };
        versions.unshift(version);
        return { version: { ...version, doc: undefined } };
      }
      case 'list_versions': return {
        versions: this.project(user, projectId).versions.map((version) => ({ ...version, doc: undefined })), nextOffset: null,
      };
      case 'read_version_document': {
        const version = this.project(user, projectId).versions.find(({ id }) => id === args.versionId);
        if (!version) throw new ServerError('not_found');
        return { doc: version.doc };
      }
      case 'delete_version': {
        const project = this.project(user, projectId, true);
        project.versions = project.versions.filter(({ id }) => id !== args.versionId);
        return {};
      }
      case 'create_upload': {
        const id = `upload-${this.uploads.size + 1}`;
        this.uploads.set(id, { name: String(args.fileName), size: Number(args.sizeBytes), bytes: new Uint8Array() });
        return { upload: { id, receivedBytes: 0 } };
      }
      case 'list_uploads': return { uploads: [] };
      case 'get_upload': return { upload: { id: args.uploadId, receivedBytes: this.uploads.get(String(args.uploadId))!.bytes.length } };
      case 'complete_upload': return {};
      case 'publish_upload': return { src: `/media/uploads/${String(args.uploadId)}.bin`, contentHash: '', name: '', metadata: {} };
      default: throw new ServerError('not_found');
    }
  }

  private async storeChunk(id: string, offset: number, request: Request): Promise<unknown> {
    const upload = this.uploads.get(id)!;
    if (offset !== upload.bytes.length) throw new ServerError('conflict', { receivedBytes: upload.bytes.length });
    upload.bytes = new Uint8Array(await new Blob([upload.bytes as Uint8Array<ArrayBuffer>, await request.arrayBuffer()]).arrayBuffer());
    return { upload: { id, receivedBytes: upload.bytes.length } };
  }

  /** `user` is who the browser is logged in as. */
  async respond(user: string | null, request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    try {
      if (!user || request.headers.get(USER_HEADER) !== user) throw new ServerError('unauthenticated');
      if (pathname === '/api/project-store/entry') return await this.entry(user, request, searchParams.get('key'));
      if (pathname === '/api/project-store/keys') {
        const keys = [...this.entries.keys()].filter((key) => key.startsWith(`${user} `)).map((key) => key.slice(user.length + 1));
        return Response.json({ keys: keys.filter((key) => projectIdFromProjectStoreKey(key) === undefined) });
      }
      if (!pathname.startsWith(HEADLESS_API)) {
        if (/^\/api\/project-store\/(?:merge|project)/.test(pathname)) this.forbidden.push(`${user} ${request.method} ${pathname}`);
        return Response.json({ error: 'not here' }, { status: 403 });
      }
      const [name, , uploadId] = pathname.slice(HEADLESS_API.length + 1).split('/');
      const result = name === 'uploads'
        ? await this.storeChunk(uploadId!, Number(searchParams.get('offset')), request)
        : await this.run(user, name!, await request.json() as Args, request.signal);
      return Response.json({ ok: true, result });
    } catch (error) {
      if (!(error instanceof ServerError)) throw error;
      const { code, message, details } = error;
      return Response.json({ ok: false, error: { code, message, details } }, { status: code === 'unauthenticated' ? 401 : 409 });
    }
  }

  private async entry(user: string, request: Request, name: string | null): Promise<Response> {
    const { key, value } = request.method === 'PUT' ? await request.json() as { key: string; value: unknown } : { key: name!, value: undefined };
    if (/^(?:projects$|project:|versions:)/.test(key)) {
      this.forbidden.push(`${user} ${request.method} ${key}`);
      return Response.json({ error: 'Documents go through the operations.' }, { status: 403 });
    }
    const own = `${user} ${key}`;
    if (request.method === 'GET') return Response.json({ found: this.entries.has(own), value: this.entries.get(own) });
    if (request.method === 'PUT') this.entries.set(own, value);
    else this.entries.delete(own);
    return Response.json({ ok: true });
  }
}
