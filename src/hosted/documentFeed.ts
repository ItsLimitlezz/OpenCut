// Hands documents from the server to the editor, which may load or draw later than they arrive.
import type { ProjectDoc } from '../editor/types';

export class DocumentFeed {
  private readonly listeners = new Set<(doc: ProjectDoc) => void>();
  private readonly replaced = new WeakSet<ProjectDoc>();
  private waiting: ProjectDoc | null = null;

  send(doc: ProjectDoc, replaced: ProjectDoc): void {
    this.replaced.add(replaced);
    this.waiting = this.listeners.size ? null : doc;
    for (const listener of [...this.listeners]) listener(doc);
  }

  /** True for a document that the editor still shows although a newer one was sent. It is no change of the person. */
  isReplaced(doc: ProjectDoc): boolean { return this.replaced.has(doc); }

  listen(listener: (doc: ProjectDoc) => void): () => void {
    this.listeners.add(listener);
    const { waiting } = this;
    this.waiting = null;
    // Not at once, because React may still be drawing.
    if (waiting) queueMicrotask(() => listener(waiting));
    return () => { this.listeners.delete(listener); };
  }

  clear(): void { this.listeners.clear(); }
}
