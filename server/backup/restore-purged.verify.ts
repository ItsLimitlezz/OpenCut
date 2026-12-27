// A project that was deleted for good, and whose media is gone, comes back with a backup from before. Nothing
// that remembers the deletion takes it away again.
import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { listExternalProjects, purgedProjectIds } from '../external-agent/projects.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { unusedMedia } from '../headless/media-cleanup.ts';
import { purgeProject } from '../headless/purge.ts';
import { uploadDir } from '../media-dir.ts';
import { getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { checkLibrary } from '../storage/library-check.ts';
import { closeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { createBackup } from './create.ts';
import { restoreBackup } from './restore.ts';

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now() + 2 * DAY;
mock.timers.enable({ apis: ['Date'], now });
const media = join(uploadDir(), 'film.mp4');
const from = join(TEST_ROOT, 'backups');
const service = async () => {
  const api = createHeadlessApi();
  await api.start();
  await api.close();
};

const { id } = await createTestProject('Film');
mkdirSync(uploadDir(), { recursive: true });
writeFileSync(media, 'film');
const { value } = await getStoredEntry(`project:${id}`) as { value: ProjectDoc };
const doc = { ...value, assets: [{ id: 'a1', name: 'Film', kind: 'video', src: '/media/uploads/film.mp4', durationInFrames: 30 }] };
await setStoredEntry(`project:${id}`, doc);
await createBackup({ to: from, withOriginals: false });
const trash = () => withAtomicProjectStore((store) => {
  store.writeEntry('projects', (store.readEntry('projects').value as object[]).map((project) => ({ ...project, deletedAt: Date.now() })));
});
await trash();
await purgeProject(id, []);
assert.deepEqual((await listExternalProjects(true)), []);
assert(existsSync(media));
mock.timers.setTime(now + DAY + 1000);
await service();
assert(!existsSync(media));

closeSqliteProjectStore();
await restoreBackup({ from, replace: true, keepKeys: false });
assert.deepEqual(await purgedProjectIds(), []);
// Also days later nothing of it goes.
for (const days of [0, 3]) {
  mock.timers.setTime(now + DAY + 2000 + days * DAY);
  await service();
  assert.deepEqual((await listExternalProjects()).map(({ name }) => name), ['Film']);
  assert.deepEqual((await getStoredEntry(`project:${id}`)).value, doc);
  assert(existsSync(media));
  assert.deepEqual(await unusedMedia(), []);
}
assert.deepEqual((await checkLibrary())!.problems, []);

// It can be deleted again, and saved in between.
await setStoredEntry(`project:${id}`, { ...doc, assets: [] });
assert.deepEqual(((await getStoredEntry(`project:${id}`)).value as ProjectDoc).assets, []);
await trash();
await purgeProject(id, []);
assert.deepEqual(await purgedProjectIds(), [id]);
console.log('restore-purged.verify: ok');
