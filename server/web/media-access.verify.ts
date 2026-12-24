import { contextFor, createTestProject, principal, refused } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import type { JsonObject } from '../headless/contract.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { applyEdit } from '../headless/transaction.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { assertReadableMedia, findMedia, mayReadMedia, mediaIn, projectWithMedia, recordMedia } from './media-access.ts';
import { accountsOf, grantsOf, person, useInProject } from './media-test.ts';

const [alice, bob, viewer, root] = [person('alice'), person('bob'), person('viewer'), person('root', true)];
const mine = await createTestProject('Mine');
const theirs = await createTestProject('Theirs');
const grants = grantsOf([
  [alice, mine.id, 'owner'],
  [bob, theirs.id, 'editor'],
  [viewer, mine.id, 'viewer'],
]);
const accounts = accountsOf(grants);
const video = (src: string): JsonObject => ({ kind: 'video', src });
const may = (user: typeof alice, name: string) => mayReadMedia(accounts, user, name);

const doc = await useInProject(mine.id, [video('/media/uploads/own.mp4')]);
await useInProject(theirs.id, [video('/media/uploads/secret.mp4')]);
const withClips = (...clips: JsonObject[]) => ({ ...doc, timelines: [{ ...doc.timelines[0]!, items: clips.map((fields, index) => ({ ...doc.timelines[0]!.items[0], id: `c${index}`, ...fields })) }] });

// Whoever has a project reads what it uses, and nothing else.
{
  assert.equal(await may(alice, 'own.mp4'), true);
  assert.equal(await may(viewer, 'own.mp4'), true);
  assert.equal(await may(bob, 'secret.mp4'), true);
  assert.equal(await may(alice, 'secret.mp4'), false);
  assert.equal(await may(bob, 'own.mp4'), false);
  assert.equal(await may(root, 'secret.mp4'), true);
  // To add something to the library takes more than reading.
  assert.equal(await projectWithMedia(accounts, viewer, 'own.mp4', 'upload'), null);
  assert.equal(await projectWithMedia(accounts, alice, 'own.mp4', 'upload'), mine.id);
}

// No spelling of a stranger's file passes in a document, and the refusal does not say whether the file exists.
{
  const CODE = (address: string) => ({ kind: 'motion-graphic', src: undefined, code: `const Card = () => <Img src={staticFile("${address}")} />;`, props: {} });
  const spellings: Array<[string, JsonObject]> = [
    ...[
      '/media/uploads/secret.mp4', 'media/uploads/secret.mp4', '//evil.test/media/uploads/secret.mp4', 'http://127.0.0.1:5199/media/uploads/secret.mp4',
      '/media/uploads/secret.mp4?x=1', '/media/uploads/secret.mp4#t=1', '/media//uploads///secret.mp4', '/media/./uploads/secret.mp4',
      '/media/uploads/x/../secret.mp4', '/x/%2e%2e/media/uploads/secret.mp4', '/media%2Fuploads%2Fsecret.mp4', '/media/uploads/%73ecret.mp4',
      '/media/upl\noads/secret.mp4', ' /media/uploads/secret.mp4 ', '\\media\\uploads\\secret.mp4', '/%6dedia/uploads/secret.mp4',
    ].map((src): [string, JsonObject] => [src, video(src)]),
    ['a prop', { kind: 'motion-graphic', src: undefined, code: 'const Card = ({ item }) => <Img src={item.props.photo} />;', props: { photo: '/media/uploads/secret.mp4' } }],
    ['the denoised sound', { ...video('/media/uploads/own.mp4'), denoisedSrc: '/media/uploads/secret.mp4' }],
    ['code', CODE('/media/uploads/secret.mp4')],
    ['escaped code', CODE('/media/uplo\\u0061ds/secret.mp4')],
    ['a style', { kind: 'text', src: undefined, props: { text: 'Hi', bgEnabled: true, bgColor: 'url(/media/uploads/secret.mp4)' } }],
  ];
  for (const [spelling, item] of spellings) {
    const error = await refused(assertReadableMedia(accounts, alice, withClips(video('/media/uploads/own.mp4'), item)), 'forbidden');
    assert.deepEqual(error.details, { media: ['secret.mp4'] }, spelling);
  }
  await assertReadableMedia(accounts, alice, withClips(video('/media/uploads/own.mp4?v=2')));
  await assertReadableMedia(accounts, root, withClips(video('/media/uploads/secret.mp4')));
  const answers = await Promise.all(['secret.mp4', 'absent.mp4'].map(async (name) => (
    (await refused(assertReadableMedia(accounts, alice, withClips(video(`/media/uploads/${name}`))), 'forbidden')).message.replace(name, 'NAME'))));
  assert.equal(answers[0], answers[1]);
  // Also in the pool, and in a document that is none.
  await refused(assertReadableMedia(accounts, alice, { ...doc, assets: [{ id: 'a', kind: 'video', src: '/media/uploads/secret.mp4' }] }), 'forbidden');
  await refused(assertReadableMedia(accounts, alice, { anything: [{ else: '/media/uploads/secret.mp4' }] }), 'forbidden');
  for (const nothing of [null, undefined, 'x', 3]) assert.equal(mediaIn(nothing).size, 0);
}

// A text that is only shown does not count, so an edit that writes one down opens nothing.
{
  const title = { kind: 'text', src: undefined, props: { text: 'x' } };
  await useInProject(mine.id, [video('/media/uploads/own.mp4'), title]);
  const caller = contextFor(principal(['edit'], mine.id)).principal;
  const stored = async () => (await loadOfflineStoredProject(mine.id))!;
  await applyEdit({
    projectId: mine.id, expectedRevision: (await stored()).revision, principal: caller,
    steps: [{ tool: 'update_item_props', args: { itemId: 'media-1', props: { text: '/media/uploads/secret.mp4' } } }],
  });
  assert(JSON.stringify((await stored()).doc).includes('secret.mp4'));
  assert.equal(await may(alice, 'secret.mp4'), false);
  await refused(applyEdit({
    projectId: mine.id, expectedRevision: (await stored()).revision, principal: caller,
    steps: [{ tool: 'edit_item', args: { updates: [{ operation: 'replace_media', itemId: 'media-0', src: '/media/uploads/secret.mp4' }] } }],
  }), 'edit_rejected');
}

// A file that arrived counts at once, for this project only. So does one that only a version still uses,
// and one that was in use before, because undoing brings it back.
{
  assert.equal(await may(alice, 'new.mp4'), false);
  await Promise.all([recordMedia(mine.id, 'new.mp4'), recordMedia(mine.id, 'new.mp4')]);
  assert.equal(await may(alice, 'new.mp4'), true);
  assert.equal(await may(bob, 'new.mp4'), false);
  await assertReadableMedia(accounts, alice, withClips(video('/media/uploads/new.mp4')));

  await setStoredEntry(`versions:${theirs.id}`, [{ id: 'v1', doc: withClips(video('/media/uploads/older.mp4')) }]);
  await setStoredEntry('projects', ((await getStoredEntry('projects')).value as JsonObject[]).map((entry) => (
    entry.id === theirs.id ? { ...entry, updatedAt: 1 + Date.now() } : entry)));
  assert.equal(await may(bob, 'older.mp4'), true);
  await useInProject(theirs.id, [video('/media/uploads/other.mp4')]);
  assert.equal(await may(bob, 'other.mp4'), true);
  assert.equal(await may(bob, 'secret.mp4'), true);
}

// Losing the project ends it.
{
  grants.get(bob.id)!.delete(theirs.id);
  assert.equal(await may(bob, 'other.mp4'), false);
  await refused(assertReadableMedia(accounts, bob, withClips(video('/media/uploads/other.mp4'))), 'forbidden');
  assert.deepEqual(await findMedia(['other.mp4', 'own.mp4'], [mine.id]), new Map([['own.mp4', mine.id]]));
}

console.log('media-access.verify: ok');
