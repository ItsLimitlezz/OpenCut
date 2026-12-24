// Two processes committing to one library must never lose an update: `occ` runs
// beside `occ serve` on the same SQLite file, so the revision check and the write
// have to be one step across processes, not only within one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import type { ProjectEditOwnershipClaim } from './project-edit-ownership.ts';

const PROJECT_ID = 'raced-project';
const WRITERS = 4;
const COMMITS_PER_WRITER = 25;
const START_WIDTH = 100;

function projectDoc(width: number): ProjectDoc {
  return {
    version: CURRENT_PROJECT_VERSION,
    assets: [],
    mediaFolders: [],
    activeTimelineId: 'timeline-1',
    timelines: [{
      id: 'timeline-1',
      name: 'Timeline 1',
      order: 0,
      fps: 30,
      width,
      height: 1080,
      items: [],
      selectedId: null,
      trackOrder: ['track-v1'],
      tracks: { 'track-v1': { kind: 'video' } },
    }],
  };
}

/** One writer: read the count, add one, commit only if nobody moved it. */
async function runWriter(ownership: ProjectEditOwnershipClaim): Promise<void> {
  const { commitOfflineStoredProject, loadOfflineStoredProject } = await import('./offline-project-store.ts');
  process.stdout.write('ready\n');
  await once(process.stdin, 'data');
  let applied = 0;
  while (applied < COMMITS_PER_WRITER) {
    const current = await loadOfflineStoredProject(PROJECT_ID);
    assert(current);
    const result = await commitOfflineStoredProject({
      projectId: PROJECT_ID,
      expectedRevision: current.revision,
      doc: projectDoc(current.doc.timelines[0]!.width + 1),
      ownership,
      canCommit: () => true,
    });
    if (result.status === 'applied') applied += 1;
    else assert.equal(result.status, 'stale');
  }
  process.exit(0);
}

async function verify(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'occ-commit-race-'));
  const restoreHome = isolateVerifyHome(root);
  const { resetSqliteStoreForTests } = await import('../storage/sqlite-store.ts');
  const { resetSearchForTests } = await import('../storage/fulltext-search.ts');
  try {
    const { setStoredEntry } = await import('../plugins/project-store.ts');
    const { loadOfflineStoredProject } = await import('./offline-project-store.ts');
    const { claimOfflineProjectOwnership } = await import('./project-edit-ownership.ts');
    await setStoredEntry(`project:${PROJECT_ID}`, projectDoc(START_WIDTH));
    await setStoredEntry('projects', [{ id: PROJECT_ID, name: 'Raced', updatedAt: 1 }]);
    const claimed = await claimOfflineProjectOwnership(PROJECT_ID, 'shared-owner');
    assert.equal(claimed.status, 'claimed');
    if (claimed.status !== 'claimed') return;

    // All writers hold the same claim, so only the revision check separates them.
    const writers = Array.from({ length: WRITERS }, () => spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), JSON.stringify(claimed.claim)],
      { stdio: ['pipe', 'pipe', 'inherit'], env: process.env },
    ));
    const exits = writers.map((writer) => once(writer, 'exit'));
    await Promise.all(writers.map((writer) => once(writer.stdout, 'data')));
    for (const writer of writers) writer.stdin.write('go\n');
    for (const exit of exits) assert.deepEqual(await exit, [0, null]);

    const final = await loadOfflineStoredProject(PROJECT_ID);
    assert.equal(
      final?.doc.timelines[0]?.width,
      START_WIDTH + WRITERS * COMMITS_PER_WRITER,
      'every commit reported as applied is still in the project',
    );
  } finally {
    resetSearchForTests();
    resetSqliteStoreForTests();
    restoreHome();
    await rm(root, { recursive: true, force: true });
  }
  console.log('offline-commit-race.verify: ok');
}

const claim = process.argv[2];
if (claim) await runWriter(JSON.parse(claim) as ProjectEditOwnershipClaim);
else await verify();
