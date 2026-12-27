// What a project that was deleted for good leaves behind for one more day: its media, for the people who had
// it. Somebody may still have it open with changes that were not saved, and can then keep them as a copy.
import { type AtomicProjectStore, getStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { DAY_MS, PURGED_MEDIA_KEY } from '../storage/media-usage.ts';

export interface PurgedMedia {
  readonly at: number;
  /** All that the project used. Others may use some of it too. */
  readonly names: readonly string[];
  /** Ids of the people who had a role in the project. */
  readonly people: readonly string[];
}

type Entries = Readonly<Record<string, PurgedMedia>>;

const readEntries = async (): Promise<Entries> => ((await getStoredEntry(PURGED_MEDIA_KEY)).value ?? {}) as Entries;
const isOver = ({ at }: PurgedMedia) => at <= Date.now() - DAY_MS;

/** For the transaction that deletes the project, so that neither can be there without the other. */
export function rememberPurged(store: AtomicProjectStore, projectId: string, media: PurgedMedia): void {
  store.writeEntry(PURGED_MEDIA_KEY, { ...store.readEntry(PURGED_MEDIA_KEY).value as Entries | undefined, [projectId]: media });
}

export async function forgetPurged(projectId: string): Promise<void> {
  await withAtomicProjectStore((store) => {
    const { [projectId]: _gone, ...others } = (store.readEntry(PURGED_MEDIA_KEY).value ?? {}) as Entries;
    store.writeEntry(PURGED_MEDIA_KEY, others);
  });
}

/** By project. `over` are those whose day has passed. */
export async function purgedProjects(): Promise<{ readonly all: readonly string[]; readonly over: ReadonlyArray<readonly [string, PurgedMedia]> }> {
  const entries = Object.entries(await readEntries());
  return { all: entries.map(([id]) => id), over: entries.filter(([, media]) => isOver(media)) };
}

/** What must not be deleted yet, although nothing uses it. */
export async function keptPurgedMedia(): Promise<string[]> {
  return Object.values(await readEntries()).filter((media) => !isOver(media)).flatMap(({ names }) => names);
}

/** What this person may still read of projects that were deleted. */
export async function purgedMediaOf(userId: string): Promise<ReadonlySet<string>> {
  return new Set(Object.values(await readEntries()).filter(({ people }) => people.includes(userId)).flatMap(({ names }) => names));
}

export async function hadPurgedProject(userId: string, projectId: string): Promise<boolean> {
  return (await readEntries())[projectId]?.people.includes(userId) === true;
}
