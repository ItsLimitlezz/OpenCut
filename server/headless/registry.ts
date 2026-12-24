// Every headless operation. A client can do exactly what is listed here.
import type { Operation } from './contract.ts';
import { agentRunOperations } from './operations/agent-runs.ts';
import { approvalOperations } from './operations/approvals.ts';
import { artifactOperations } from './operations/artifacts.ts';
import { captionPresetOperations } from './operations/caption-presets.ts';
import { editorOperations } from './operations/editor.ts';
import { editOperations } from './operations/edits.ts';
import { editorMediaOperations } from './operations/editor-media.ts';
import { frameOperations } from './operations/frames.ts';
import { jobOperations } from './operations/jobs.ts';
import { mediaOperations } from './operations/media.ts';
import { projectOperations } from './operations/projects.ts';
import { proposalOperations } from './operations/proposals.ts';
import { serviceOperations } from './operations/service.ts';
import { transcriptionOperations } from './operations/transcriptions.ts';
import { uploadOperations } from './operations/uploads.ts';
import { versionOperations } from './operations/versions.ts';

export const OPERATIONS: readonly Operation[] = [
  ...projectOperations,
  ...mediaOperations,
  ...uploadOperations,
  ...editorMediaOperations,
  ...editOperations,
  ...editorOperations,
  ...captionPresetOperations,
  ...proposalOperations,
  ...agentRunOperations,
  ...approvalOperations,
  ...versionOperations,
  ...transcriptionOperations,
  ...frameOperations,
  ...jobOperations,
  ...artifactOperations,
  ...serviceOperations,
];
