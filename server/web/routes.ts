// What the web listener answers, and to whom. Every other path gets 403, also when the editor's own
// server has a route there, so a new route stays closed until somebody puts it into this table.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  APPROVED_FOLDERS_PATH, type EditorOperations, MEDIA_CLEANUP_PATH, SERVER_IMPORT_PATH, SERVER_MEDIA_SCAN_PATH, SERVER_STORAGE_PATH,
  SERVER_UPDATE_PATH, TRASH_PATH,
} from '../../shared/hosted-editor.ts';
import { API_PREFIX, ApiError } from '../headless/contract.ts';
import type { HeadlessApi } from '../headless/http.ts';
import { isWebSetting } from '../headless/provider-keys.ts';
import type { RoutePolicy, WebCall } from './contract.ts';
import { handleApprovedFolders } from './folders.ts';
import { watchAccess } from './live.ts';
import { principalFor } from './principal.ts';
import { handleServerImport, handleServerMediaScan } from './server-import.ts';
import { handleServerStorage } from './storage.ts';
import { assertNotPurged, handleMediaCleanup, handleTrash } from './trash.ts';
import { handleServerUpdate } from './updates.ts';

export interface RouteParts {
  readonly api: HeadlessApi;
  /** The token in the cookie of a request. */
  readonly sessionToken: (req: IncomingMessage) => string | undefined;
  readonly handleProjectStore: (call: WebCall, res: ServerResponse) => Promise<void>;
  /** Come first, so they also decide about the paths that this table leaves to admins. */
  readonly mediaRoutes: readonly RoutePolicy[];
}

const READ = ['GET', 'HEAD'];
const ANY = [...READ, 'POST', 'PUT', 'PATCH', 'DELETE'];

/** These paths and everything below them. */
const under = (...paths: string[]) => new RegExp(`^(?:${paths.join('|')})(?:/.*)?$`);

function requireAdmin({ session }: WebCall): readonly string[] {
  if (!session.user.isAdmin) throw new ApiError('forbidden', 'Only an administrator of this server may use this.');
  return [];
}

/**
 * What a member may call in the projects they were given. Left out is what spends money, such as the
 * approval of a paid action, and what reads folders or the state of the server.
 */
const EDITOR_OPERATIONS: Readonly<Record<keyof EditorOperations, true>> = {
  open_project: true, watch_project: true, read_version_document: true, save_editor_view: true,
  claim_writer: true, renew_writer: true, release_writer: true, save_project: true, update_project: true,
  import_project_document: true, publish_upload: true, prepare_previews: true,
};
const MEMBER_OPERATIONS: ReadonlySet<string> = new Set([
  ...Object.keys(EDITOR_OPERATIONS),
  'list_projects', 'create_project', 'read_timeline', 'list_assets', 'describe_tools', 'inspect', 'apply_edit',
  'propose_edit', 'list_proposals', 'read_proposal', 'approve_proposal', 'reject_proposal',
  'list_approvals', 'reject_action', 'list_questions', 'answer_question',
  'list_versions', 'read_version', 'save_version', 'restore_version', 'delete_version',
  'list_caption_presets', 'save_caption_preset', 'rename_caption_preset', 'delete_caption_preset',
  'create_upload', 'get_upload', 'list_uploads', 'complete_upload', 'import_upload', 'cancel_upload',
  'start_export', 'start_transcription', 'get_job', 'list_jobs', 'cancel_job', 'render_frames',
  'list_artifacts', 'get_artifact', 'get_export_check', 'delete_artifact',
]);

function headlessRoutes({ api, sessionToken }: RouteParts): readonly RoutePolicy[] {
  const handle: RoutePolicy['handle'] = ({ req, accounts, session: { user } }, res) => api.handle(req, res, async (_req, projectId) => {
    // Read again, because access may have ended while the body was on its way.
    const token = sessionToken(req) ?? '';
    const session = accounts.sessionFor(token);
    if (!session) throw new ApiError('unauthenticated', 'You are logged out. Log in again.');
    if (projectId !== undefined) {
      await assertNotPurged(accounts, session.user, projectId);
      watchAccess(res, accounts, token, session, [projectId]);
    }
    return principalFor(session, accounts, projectId);
  }, (projectId) => accounts.grantCreated(user.id, projectId));
  // The API itself checks the project, which is in the path here and in the body below.
  const checkedLater = () => [];
  return [
    { methods: ['PUT'], path: under(`${API_PREFIX}/uploads`), authorize: checkedLater, handle },
    { methods: READ, path: under(`${API_PREFIX}/artifacts`), authorize: checkedLater, handle },
    {
      methods: ['POST'],
      path: new RegExp(`^${API_PREFIX}/(?!mcp$)\\w+$`),
      authorize: (call) => (MEMBER_OPERATIONS.has(call.url.pathname.slice(API_PREFIX.length + 1)) ? [] : requireAdmin(call)),
      handle,
    },
  ];
}

/** Where the server keeps its files, and what it may read, is up to whoever starts it. */
function requireOwnSettings(call: WebCall, settings: unknown = call.body): readonly string[] {
  requireAdmin(call);
  const place = Object.keys(Object(settings)).find((name) => !isWebSetting(name));
  if (place) throw new ApiError('forbidden', `${place} can only be changed in the configuration of the server.`);
  return [];
}

/** Of the editor's own server. All of it either spends money, or takes files without saying of which project. */
const ADMIN_ROUTES: readonly RoutePolicy[] = [
  { methods: READ, path: /^\/api\/keys$/, authorize: requireAdmin },
  { methods: ['POST'], path: /^\/api\/keys$/, json: true, authorize: (call) => requireOwnSettings(call) },
  { methods: ['POST'], path: /^\/api\/keys\/test$/, json: true, authorize: (call) => requireOwnSettings(call, call.body?.overrides) },
  { methods: READ, path: under('/media/uploads'), authorize: requireAdmin },
  // Without DELETE and /upload/list: MEDIA_CLEANUP_PATH deletes only what no project of anybody uses.
  { methods: ['POST', 'PUT'], path: /^\/upload$/, authorize: requireAdmin },
  {
    methods: ANY,
    path: under(
      '/llm', '/assemblyai', '/e2b/run', '/e2b/transcode-alpha',
      '/generate/image', '/generate/voice', '/generate/sound', '/generate/music', '/generate/video',
      '/generate/progress', '/generate/subtitles',
      '/api/agent-runs', '/api/codex', '/api/claude-code', '/api/copilot', '/api/xai-oauth', '/api/decision/jev',
      '/api/transcribe', '/api/assemblyai-upload', '/api/isolate-voice', '/api/upload-post',
      '/api/stock-search', '/api/import-url', '/api/local-media', '/api/web-browser', '/api/hf-proxy',
      '/api/firecrawl/search', '/api/firecrawl/map', '/api/firecrawl/crawl', '/api/firecrawl/batch',
      '/api/skills', '/api/plugins', '/api/asr-models', '/api/model-packs',
      '/upload/presign', '/upload/hydrate', '/upload/multipart',
      '/api/waveform', '/api/filmstrip', '/api/media-frame', '/api/media-poster', '/api/preview-proxy', '/api/preview-proxy-file',
      '/api/normalize-media', '/api/extract-audio', '/api/probe-media',
      '/export', '/render-still', '/render-clip', '/api/export-qa',
      '/api/detect-scenes', '/api/track-objects', '/api/auto-grade', '/api/extract-frames',
    ),
    authorize: requireAdmin,
  },
];

/** The first entry that fits the method and the path decides. */
export function routeTable(parts: RouteParts): readonly RoutePolicy[] {
  return [
    ...parts.mediaRoutes,
    ...headlessRoutes(parts),
    {
      methods: ['GET', 'POST', 'PUT', 'DELETE'],
      path: under('/api/project-store'),
      json: true,
      authorize: () => [], // The handler decides by key.
      handle: parts.handleProjectStore,
    },
    { methods: READ, path: /^\/api\/system-fonts$/, authorize: () => [] },
    { methods: ['GET', 'POST'], path: new RegExp(`^${SERVER_UPDATE_PATH}$`), json: true, authorize: requireAdmin, handle: handleServerUpdate },
    { methods: ['GET', 'POST'], path: new RegExp(`^${APPROVED_FOLDERS_PATH}$`), json: true, authorize: requireAdmin, handle: handleApprovedFolders },
    { methods: ['GET', 'POST'], path: new RegExp(`^${SERVER_STORAGE_PATH}$`), json: true, authorize: requireAdmin, handle: handleServerStorage },
    { methods: ['GET', 'POST'], path: new RegExp(`^${MEDIA_CLEANUP_PATH}$`), json: true, authorize: requireAdmin, handle: handleMediaCleanup },
    { methods: ['GET', 'POST'], path: new RegExp(`^${TRASH_PATH}$`), json: true, authorize: () => [], handle: handleTrash }, // Decides by project.
    { methods: ['POST'], path: new RegExp(`^${SERVER_MEDIA_SCAN_PATH}$`), json: true, authorize: requireAdmin, handle: handleServerMediaScan },
    { methods: ['POST'], path: new RegExp(`^${SERVER_IMPORT_PATH}$`), json: true, authorize: requireAdmin, handle: handleServerImport },
    ...ADMIN_ROUTES,
  ];
}
