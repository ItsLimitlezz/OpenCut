// Keeps on the server where the person is in a project, so that they go on there on another machine.
import type { EditorView } from '../../shared/hosted-editor';
import type { CallOperation } from './headlessClient';

const VIEW_AFTER_MS = 3_000;

export class ViewReporter {
  private readonly current: () => EditorView | null;
  private readonly call: CallOperation;
  private readonly projectId: string;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(call: CallOperation, projectId: string, current: ViewReporter['current']) {
    this.call = call;
    this.projectId = projectId;
    this.current = current;
  }

  /** The playhead, the zoom or the open timeline changed. */
  changed(): void {
    this.timer ??= setTimeout(() => this.report(), VIEW_AFTER_MS);
  }

  report(): void {
    const view = this.take();
    if (view) void this.call('save_editor_view', view).catch(() => undefined);
  }

  /** The view that the server does not have yet. */
  take(): ({ projectId: string } & EditorView) | null {
    if (!this.timer) return null;
    clearTimeout(this.timer);
    this.timer = undefined;
    const view = this.current();
    return view && { projectId: this.projectId, ...view };
  }
}
