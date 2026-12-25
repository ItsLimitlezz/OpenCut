// What counts as a change of a project. The document also holds which clips are selected and which timeline
// is open, and those belong to the person who looks at it.
import type { ProjectDoc } from '../editor/types';

const SELECTION = new Set(['selectedId', 'selectedIds']);

function sameExcept(left: object, right: object, ignored: ReadonlySet<string>): boolean {
  const names = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...names].every((name) => ignored.has(name) || Reflect.get(left, name) === Reflect.get(right, name));
}

const NAVIGATION = new Set(['activeTimelineId', 'timelines']);

/** The reducers keep every part that they do not change, so comparing references is enough. */
export function onlySelectionChanged(before: ProjectDoc, after: ProjectDoc): boolean {
  return sameExcept(before, after, NAVIGATION)
    && before.timelines.length === after.timelines.length
    && before.timelines.every((timeline, index) => sameExcept(timeline, after.timelines[index]!, SELECTION));
}

/** `doc` as somebody else left it, with the timeline and the clips that this person has in front of them. */
export function keepSelection(doc: ProjectDoc, shown: ProjectDoc): ProjectDoc {
  const timelines = doc.timelines.map((timeline) => {
    const before = shown.timelines.find(({ id }) => id === timeline.id);
    const exists = (id: string | null | undefined) => timeline.items.some((item) => item.id === id);
    const selectedIds = before?.selectedIds?.filter(exists);
    return {
      ...timeline,
      selectedId: exists(before?.selectedId) ? before!.selectedId : null,
      selectedIds: selectedIds?.length ? selectedIds : undefined,
    };
  });
  const isOpen = timelines.some(({ id }) => id === shown.activeTimelineId);
  return { ...doc, timelines, activeTimelineId: isOpen ? shown.activeTimelineId : doc.activeTimelineId };
}
