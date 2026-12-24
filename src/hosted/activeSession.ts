// The project that is open in this window. The editor's store, saves by agents and the timeline's view state
// reach the session here, without passing it through every component.
import type { ProjectSession } from './projectSession';

let active: ProjectSession | null = null;

export function setActiveSession(session: ProjectSession | null): void {
  active = session;
}

export function activeSession(projectId?: string): ProjectSession | null {
  return active && (projectId === undefined || active.projectId === projectId) ? active : null;
}

/** False while a person may only look: as a viewer, or because somebody else edits. Always true outside a server. */
export function mayChangeProject(): boolean {
  return active?.getState().canEdit ?? true;
}

export const mayExport = (): boolean => !active?.getState().isViewer;
