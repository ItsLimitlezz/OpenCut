// The operations of the headless API that are not only for administrators.
import type { EditorOperations } from '../../shared/hosted-editor.ts';

const EDITOR_OPERATIONS: Readonly<Record<keyof EditorOperations, true>> = {
  open_project: true, watch_project: true, read_version_document: true, save_editor_view: true,
  claim_writer: true, renew_writer: true, release_writer: true, save_project: true, update_project: true,
  import_project_document: true, publish_upload: true, prepare_previews: true,
};

/**
 * What a member may call in the projects they were given, in the web editor and with a key. Left out is what
 * spends money, such as the approval of a paid action, and what reads folders or the state of the server.
 */
export const MEMBER_OPERATIONS: ReadonlySet<string> = new Set([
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
