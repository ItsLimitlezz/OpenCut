import { contextFor, createTestProject, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import Ajv from 'ajv';
import { buildCaptionPages } from '../../src/captions/captionPages.ts';
import type { ProjectDoc, TimelineItem } from '../../src/editor/types.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { claimOfflineProjectOwnership, releaseProjectEditOwnership } from '../external-agent/project-edit-ownership.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import type { ApiError, JsonObject } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { EDIT_TOOLS, INSPECT_TOOLS } from './edit-tools.ts';
import { editOperations } from './operations/edits.ts';
import { OPERATIONS } from './registry.ts';

const HOST_PATH = '/srv/private-footage/interview-master.mov';
const words = ['Hello', 'there', 'general', 'audience'].map((text, index) => ({
  text, start: index * 400, end: index * 400 + 350,
}));

const requests: string[] = [];
globalThis.fetch = async (input) => {
  requests.push(String(input));
  throw new Error('no network in this test');
};

/** Tools of the editor that this API does not have. No answer may send a client to look for them. */
const here = new Set<string>([...EDIT_TOOLS, ...INSPECT_TOOLS, ...OPERATIONS.map(({ name }) => name)]);
const elsewhere = (JSON.parse(readFileSync(new URL('../../assets/agent/openchatcut-tool-schemas.json', import.meta.url), 'utf8')).edit as Array<{ name: string }>)
  .map(({ name }) => name).filter((name) => !here.has(name));
const NOT_HERE = new RegExp(`.{0,60}(?:\\b(?:${[...elsewhere, 'isolate_person'].join('|')})\\b|audio-fx).{0,60}`);
const namesOnlyWhatIsHere = (text: string): void => assert.equal(NOT_HERE.exec(text)?.[0], undefined);

const dispatcher = createDispatcher(editOperations);
async function call(name: string, args: JsonObject, scope: 'read' | 'edit' = 'read'): Promise<JsonObject> {
  try {
    const answer = await dispatcher.dispatch(name, args, contextFor(principal([scope])));
    // The descriptions in the library are its content, not advice.
    namesOnlyWhatIsHere(JSON.stringify(answer, (key, value) => key === 'description' ? undefined : value));
    return answer;
  } catch (error) {
    if ((error as ApiError).code === 'edit_rejected') namesOnlyWhatIsHere((error as ApiError).message);
    throw error;
  }
}
const stored = async (id: string) => (await loadOfflineStoredProject(id))!;

/** Three text clips and one interview with a transcript, whose master lives outside the library. */
async function createInterview(): Promise<{ id: string; revision: string }> {
  const { id } = await createTestProject('Interview', 3);
  const key = `project:${id}`;
  const doc = (await getStoredEntry(key)).value as ProjectDoc;
  const media = {
    name: 'interview.mov', src: '/media/uploads/interview.mp4', originalFilePath: HOST_PATH,
    sourceFilename: 'interview-master.mov', durationInFrames: 90, transcript: words,
  };
  const [timeline] = doc.timelines;
  await setStoredEntry(key, {
    ...doc,
    assets: [
      { ...media, id: 'asset-interview', kind: 'video' },
      { id: 'asset-photo', name: 'photo.png', kind: 'image', src: '/media/uploads/photo.png', durationInFrames: 90, originalFilePath: HOST_PATH },
    ],
    timelines: [{
      ...timeline!,
      items: [
        ...timeline!.items,
        { ...media, id: 'interview', track: 'track_v1', kind: 'video', startFrame: 90, sourceAssetId: 'asset-interview' },
      ],
    }],
  });
  return { id, revision: (await stored(id)).revision };
}

async function apply(project: { id: string; revision: string }, edits: JsonObject[]): Promise<JsonObject & { results: Array<{ tool: string; timeline: { id: string; name: string }; result: unknown }> }> {
  const result = await call('apply_edit', { projectId: project.id, expectedRevision: project.revision, edits }, 'edit');
  return result as Awaited<ReturnType<typeof apply>>;
}
const step = (tool: string, args: JsonObject = {}) => ({ tool, args });

/** Shorthands for one edit after another on the same project. */
function editing(id: string) {
  const clip = async (itemId: string) => (await stored(id)).doc.timelines[0]!.items.find((item) => item.id === itemId);
  return {
    clip,
    async edit(tool: string, args: JsonObject) {
      const { revision } = await stored(id);
      return (await apply({ id, revision }, [step(tool, args)])).results[0]!.result as Record<string, any>;
    },
    async rejected(tool: string, args: JsonObject, message: RegExp) {
      const before = await stored(id);
      await refused(apply({ id, revision: before.revision }, [step(tool, args)]), 'edit_rejected', message);
      assert.deepEqual(await stored(id), before);
    },
    /** The clip is in the project, and both say that it covers `durationInFrames` from `startFrame` on. */
    async assertAt(told: Record<string, any>, startFrame: number, durationInFrames: number, note?: RegExp) {
      for (const place of [told, (await clip(told.itemId))!]) assert.deepEqual([place.startFrame, place.durationInFrames], [startFrame, durationInFrames]);
      assert.match(String(told.note), note ?? /^undefined$/);
    },
  };
}

/** Tools that differ from the editor's have verifies of their own: attach-transcript and clean-script. */
type OwnTool = 'transcribe_track' | 'clean_script';
// One valid call of every other edit tool, in an order in which they work on one project.
const EXAMPLES: Record<Exclude<(typeof EDIT_TOOLS)[number], OwnTool>, JsonObject> = {
  apply_script: {}, // Filled in from read_script below.
  edit_item: { adds: [{ type: 'video', assetId: 'asset-interview', fromFrame: 300 }, { type: 'text', text: 'Hi', fromFrame: 500 }] },
  update_item_props: { itemId: 'item-0', props: { text: 'https://example.com/ is only text' } },
  move_item: { itemId: 'item-0', startFrame: 1000 },
  set_item_timing: { itemId: 'item-0', durationInFrames: 20, fadeInSeconds: 0.2 },
  split_item: { itemId: 'interview', atFrame: 150 },
  duplicate_item: { itemId: 'item-1' },
  remove_item: { itemId: 'item-1', ripple: true },
  edit_track: { action: 'create', json: '{"trackType":"audio","name":"Music"}' },
  manage_timelines: { action: 'create', name: 'Short', ratio: '9:16', activate: false },
  set_aspect_ratio: { ratio: '9:16', fit: 'cover' },
  edit_captions: { action: 'enable', preset: 'netflix' },
  manage_effects: { action: 'add', targetItemId: 'interview', assetId: 'builtin:fx-luma-key' },
  add_motion_graphic: { templateName: '' },
  add_audio: { audioName: 'aud_groove' },
  manage_markers: { action: 'create', fromFrame: 10, note: 'Check this' },
  update_watermark: { enabled: true, text: 'Draft' },
  clear_timeline: {},
};
// One valid call of every inspect tool, and something its result must contain.
const LOOKUPS: Record<(typeof INSPECT_TOOLS)[number], [JsonObject, string]> = {
  read_project: [{}, 'asset-interview'],
  read_script: [{}, 'general'],
  read_transcript: [{}, 'general'],
  find_transcript: [{ query: 'general audience' }, '"wordStart":2'],
  read_captions: [{ list: true }, 'tracks'],
  browse_library: [{ category: 'fx', query: 'luma' }, 'builtin:fx-luma-key'],
  list_templates: [{}, 'categories'],
  search_templates: [{ query: 'title' }, 'category'],
  list_audio: [{}, 'aud_groove'],
};

// Every edit tool works without an editor, on its own, in this process only.
{
  assert.deepEqual([...Object.keys(EXAMPLES), 'transcribe_track', 'clean_script'].sort(), [...EDIT_TOOLS].sort());
  let { id, revision } = await createInterview();
  for (const [tool, example] of Object.entries(EXAMPLES)) {
    let args = example;
    if (tool === 'apply_script') {
      const script = (await call('inspect', { projectId: id, tool: 'read_script' })).result as { content: string };
      args = { timelineMd: script.content.replace('### Title 2\n[c1] 30f', '### Title 2\n[gap 30f]') };
      assert.notEqual(args.timelineMd, script.content);
    }
    const timeline = (await stored(id)).doc.timelines.find((candidate, _, { length }) => length === 1 || candidate.name === 'Sequence 1')!;
    const result = await apply({ id, revision }, [step(tool, args)]);
    assert.deepEqual(result.results[0]!.timeline, { id: timeline.id, name: timeline.name });
    assert.equal(result.changed, true, `${tool} changed nothing`);
    assert.equal(result.projectId, id);
    assert.equal(result.previousRevision, revision);
    assert.equal(result.results[0]!.tool, tool);
    assert(!JSON.stringify(result).includes('private-footage'), `${tool} reveals a host path`);
    revision = String(result.revision);
    assert.equal((await stored(id)).revision, revision);
  }
  assert.deepEqual(requests, [], 'an edit tool reached for the network');
}

// Later steps build on earlier ones, and new ids come back even in a long reply.
{
  const project = await createTestProject();
  const adds = Array.from({ length: 100 }, (_, index) => ({ type: 'text', text: `Line ${index}`, fromFrame: 100 + index * 30, durationInFrames: 30 }));
  const result = await apply(project, [
    step('edit_item', { adds }),
    step('move_item', { itemId: 'item-0', startFrame: 5000 }),
    step('manage_effects', { action: 'list' }),
  ]);
  const placed = (result.results[0]!.result as { results: Array<{ placed: { itemId: string } }> }).results.map((entry) => entry.placed.itemId);
  const { doc } = await stored(project.id);
  assert.equal(placed.length, 100);
  assert(placed.every((itemId) => doc.timelines[0]!.items.some((item) => item.id === itemId)));
  assert.equal(doc.timelines[0]!.items.find((item) => item.id === 'item-0')!.startFrame, 5000);
  assert.match(JSON.stringify(result.results[2]), /"effects":\[\{"assetId"/);
  assert.equal((result.changes as unknown[]).length, 2);
}

// A timeline that a step opens is the one the next steps and the next requests work on.
{
  const project = await createTestProject();
  const text = step('edit_item', { adds: [{ type: 'text', text: 'Hi' }] });
  const { revision } = await apply(project, [step('manage_timelines', { action: 'create', name: 'Short' }), text]);
  await apply({ id: project.id, revision: String(revision) }, [text]);
  const { doc } = await stored(project.id);
  const clips = () => doc.timelines.map(({ name, items }) => [name, items.length]);
  assert.deepEqual(clips(), [['Sequence 1', 2], ['Short', 2]]);
  assert.equal(doc.timelines.find(({ id }) => id === doc.activeTimelineId)!.name, 'Short');

  // Every answer names that timeline. A clip that only another one has is not simply unknown.
  const [main, short] = doc.timelines.map(({ id, name }) => ({ id, name }));
  const { edit, rejected } = editing(project.id);
  const moved = { itemId: 'item-0', startFrame: 500 };
  const hint = new RegExp(`The clip is on timeline "Sequence 1" \\(${main!.id}\\), but edits act on the active timeline, "Short"\\. Make manage_timelines action=switch the first step\\.$`);
  await rejected('move_item', moved, hint);
  await rejected('edit_item', { updates: [{ type: 'text', ...moved }] }, hint);
  await rejected('edit_track', { action: 'reorder_items', trackId: 'V1', json: '{"itemIds":["item-1","item-0"]}' }, hint);
  await rejected('move_item', { itemId: 'gone', startFrame: 500 }, /^no item gone$/);
  const { results } = await apply({ id: project.id, revision: (await stored(project.id)).revision }, [
    step('manage_timelines', { action: 'switch', timelineId: main!.id }), step('move_item', moved),
  ]);
  assert.deepEqual(results.map(({ timeline }) => timeline), [short, main]);
  // A copy has the clips of the original under the same ids, so there the name is all that tells them apart.
  const { duplicated } = await edit('manage_timelines', { action: 'duplicate', timelineId: main!.id, name: 'Copy' });
  const { results: [inCopy] } = await apply({ id: project.id, revision: (await stored(project.id)).revision }, [step('move_item', { ...moved, startFrame: 900 })]);
  assert.deepEqual(inCopy!.timeline, { id: duplicated.id, name: 'Copy' });
}

// Clips on one track never overlap, so a clip does not always go where an edit wants it. The answer
// names the real place and every new clip. An edit that has no effect at all is refused.
{
  // item-0 covers the frames 0 to 29, item-1 the frames 30 to 59.
  const { id } = await createTestProject();
  const { clip, edit, rejected, assertAt } = editing(id);
  const text = (fields: JsonObject) => ({ type: 'text', text: 'Hi', durationInFrames: 30, ...fields });
  const add = async (fields: JsonObject) => {
    const { placed, note } = (await edit('edit_item', { adds: [text(fields)] })).results[0];
    return { ...placed, note };
  };
  await assertAt(await add({ fromFrame: 10 }), 60, 30, /nearest free place/);
  await assertAt(await add({ fromFrame: 200 }), 200, 30);
  await rejected('move_item', { itemId: 'item-0', startFrame: 40 }, /item-0 stays on V1 at frame 0 for 30 frames/);
  await rejected('set_item_timing', { itemId: 'item-0', durationInFrames: 45 }, /item-0 stays on V1/);
  await assertAt(await edit('set_item_timing', { itemId: 'item-0', durationInFrames: 20 }), 0, 20);
  const { results: [moved] } = await edit('edit_item', { updates: [{ type: 'text', itemId: 'item-1', startFrame: 5 }] });
  await assertAt(moved, 20, 30, /not exactly the requested place/);

  const first = await edit('split_item', { itemId: 'item-0', atFrame: 15 });
  await assertAt(first, 0, 15);
  await assertAt(first.newItem, 15, 5);
  for (const atFrame of [0, 15, 500]) await rejected('split_item', { itemId: 'item-0', atFrame }, /covers the frames 0 to 14/);
  await assertAt(await edit('duplicate_item', { itemId: 'item-1' }), 230, 30);
  await assertAt(await edit('add_motion_graphic', { templateName: 'Dark Tech', startFrame: 1000 }), 1000, 90);
  await edit('edit_track', { action: 'create', json: '{"trackType":"audio"}' });
  await assertAt(await edit('add_audio', { audioName: 'aud_groove', startFrame: 30 }), 30, 600);
  await assertAt(await edit('add_audio', { audioName: 'aud_groove', startFrame: 40 }), 630, 600, /nearest free place/);

  const { created: [{ id: insert }] } = await edit('manage_timelines', { action: 'create', name: 'Insert', activate: false });
  const noTrack = /There is no video track "V9"\. Create one with edit_track action=create json=\{"trackType":"video"\} and name it by the id in the answer/;
  await rejected('edit_item', { adds: [text({ track: 'V9' })] }, noTrack);
  await rejected('add_motion_graphic', { templateName: 'Dark Tech', track: 'V9' }, noTrack);
  await rejected('manage_timelines', { action: 'insert', timelineId: insert, track: 'V9' }, noTrack);
  await rejected('add_audio', { audioName: 'aud_groove', track: 'V1' }, /There is no audio track "V1"/);
  const { created: [{ id: created }] } = await edit('edit_track', { action: 'create', json: '{"trackType":"video"}' }); // As the message says.
  await assertAt(await add({ track: created, fromFrame: 0 }), 0, 30);
  await rejected('update_item_props', { itemId: 'item-0', props: { txt: 'Hi' } }, /no prop "txt"\. It has: text,/);
  await rejected('edit_item', { updates: [{ type: 'text', itemId: 'item-0', props: { txt: 'Hi' } }] }, /no prop "txt"/);
  const look = {
    fontFamily: 'Inter', fontStyle: 'italic', fontWeight: 700, fontSize: 64, color: '#ff0000', align: 'left', letterSpacing: 2, lineHeight: 1.2, textShadow: '0 2px 4px #000',
    bgEnabled: true, bgColor: '#000000', bgBorder: '1px solid #fff', bgRadius: 8, bgPaddingX: 10, bgPaddingY: 6, bgBlur: 4, bgShadow: '0 2px 4px #000',
  };
  await edit('update_item_props', { itemId: 'item-0', props: look });
  assert.deepEqual((await clip('item-0'))!.props, { text: 'Title 0', ...look });

  // What the client writes stays. The editor's own words for what it leaves out are Chinese.
  for (const [fields, name, shown] of [
    [{ type: 'text', text: 'Mine', name: 'Lower third' }, 'Lower third', 'Mine'],
    [{ type: 'text', text: ' ' }, 'Text', 'Text'],
    [{ type: 'solid' }, 'Solid', undefined],
  ] as const) {
    const { results: [{ placed }] } = await edit('edit_item', { adds: [fields] });
    const added = (await clip(placed.itemId))!;
    assert.deepEqual([added.name, added.props!.text], [name, shown]);
    await edit('remove_item', { itemId: placed.itemId });
  }

  await edit('edit_track', { action: 'update', trackId: 'V1', json: '{"locked":true}' });
  for (const [tool, args] of [
    ['move_item', { itemId: 'item-0', startFrame: 5000 }],
    ['set_item_timing', { itemId: 'item-0', durationInFrames: 5 }],
    ['update_item_props', { itemId: 'item-0', props: { text: 'x' } }],
    ['split_item', { itemId: 'item-0', atFrame: 5 }],
    ['duplicate_item', { itemId: 'item-0' }],
    ['remove_item', { itemId: 'item-0' }],
    ['manage_timelines', { action: 'insert', timelineId: insert, track: 'V1' }],
    ['add_motion_graphic', { templateName: 'Dark Tech' }],
    ['edit_item', { adds: [text({ fromFrame: 5000 })] }],
    ['edit_item', { updates: [{ type: 'text', itemId: 'item-0', startFrame: 5000 }] }],
    ['edit_item', { deletes: [{ type: 'text', id: 'item-0' }] }],
  ] as Array<[string, JsonObject]>) await rejected(tool, args, /Track V1 is locked\. .* trackId=V1 /);
  await rejected('edit_item', { adds: [{ type: 'effect', targetItemId: 'item-0', assetId: 'builtin:zoom' }] }, /Track V1 is locked\./);
  await edit('edit_track', { action: 'update', trackId: 'V1', json: '{"locked":false}' }); // As the message says.

  // A clip that is linked to one on a locked track cannot be removed without it.
  const { doc } = await stored(id);
  const music = doc.timelines[0]!.items.find(({ kind }) => kind === 'audio')!;
  await setStoredEntry(`project:${id}`, {
    ...doc,
    timelines: [{ ...doc.timelines[0]!, linkGroups: [{ id: 'link', mode: 'linked', anchorItemId: 'item-0', itemIds: ['item-0', music.id] }] }, ...doc.timelines.slice(1)],
  });
  await edit('edit_track', { action: 'update', trackId: 'A1', json: '{"locked":true}' });
  await rejected('remove_item', { itemId: 'item-0' }, /was not removed/);
  await rejected('edit_item', { deletes: [{ type: 'text', id: 'item-0' }] }, /was not removed/);
}

// The same for everything else that an answer tells about: it is what the project has now.
{
  const { id } = await createInterview(); // The titles cover the frames 0 to 89, the interview the frames 90 to 179.
  const { clip, edit, rejected, assertAt } = editing(id);
  const effect = { targetItemId: 'interview', assetId: 'builtin:fx-luma-key' };
  const { effect: { effectId } } = await edit('manage_effects', { action: 'add', ...effect });
  const { newItem: { itemId: second } } = await edit('split_item', { itemId: 'interview', atFrame: 150 });
  const { results: [{ transition }] } = await edit('edit_item', {
    adds: [{ type: 'transition', assetId: 'builtin:tr-soft-wipe', incomingItemId: second, durationInFrames: 12.5 }],
  });
  const storedTransition = async () => (await stored(id)).doc.timelines[0]!.transitions!.map(({ type, durationInFrames }) => ({ type, durationInFrames }));
  assert.equal(transition.durationInFrames, 13);
  assert.deepEqual(await storedTransition(), [{ type: 'soft-wipe', durationInFrames: 13 }]);
  const change = (fields: JsonObject): [string, JsonObject] => ['edit_item', { updates: [{ type: 'transition', id: transition.id, ...fields }] }];
  for (const transitionType of ['sparkle', 'audio-cross-fade']) {
    await rejected(...change({ transitionType }), new RegExp(`unknown transition transitionType ${transitionType}`));
  }
  for (const [fields, now] of [
    [{ transitionType: 'soft-wipe', durationInFrames: 900 }, { type: 'soft-wipe', durationInFrames: 30 }], // As long as the shorter clip.
    [{ transitionType: 'dip-to-black', durationInFrames: 9.6 }, { type: 'dip-to-black', durationInFrames: 10 }],
  ]) {
    assert.deepEqual((await edit(...change(fields!))).results[0].patch, now);
    assert.deepEqual(await storedTransition(), [now]);
  }

  const { fadeInFrames } = await edit('set_item_timing', { itemId: 'item-0', fadeInSeconds: 10 });
  assert.deepEqual([fadeInFrames, (await clip('item-0'))!.fadeInFrames], [30, 30]);
  await edit('move_item', { itemId: 'item-2', startFrame: 200 });
  // Twice as long, it would push the second half into the title behind it.
  await rejected('edit_item', { updates: [{ type: 'video', itemId: 'interview', speed: 0.5, volume: 0.4 }] }, /interview stays at speed 1\. .* later clip/);
  assert.equal((await edit('edit_item', { updates: [{ type: 'video', itemId: 'interview', speed: 2 }] })).results[0].durationInFrames, 30);

  const reorder = (...itemIds: string[]): [string, JsonObject] => ['edit_track', { action: 'reorder_items', trackId: 'V1', json: JSON.stringify({ itemIds }) }];
  await rejected(...reorder('interview', 'item-0'), /The clips keep their order/); // item-1 is between them.
  const { items } = await edit(...reorder('item-1', 'item-0'));
  assert.deepEqual(items.slice(0, 2).map((item: { id: string }) => item.id), ['item-1', 'item-0']);

  // The later one of two adds pushes the earlier one away.
  const title = (text: string) => ({ type: 'text', text, fromFrame: 1000, durationInFrames: 30 });
  const { results } = await edit('edit_item', { adds: [title('First'), title('Second')], ripple: true });
  await assertAt(results[0].placed, 1030, 30);
  await assertAt(results[1].placed, 1000, 30);

  // Library entries go where every other clip goes, and their answers have the same fields.
  await edit('edit_track', { action: 'create', json: '{"trackType":"audio"}' });
  for (const [entry, startFrame] of [
    [{ type: 'audio', assetId: 'library:sound:simple-whoosh', fromFrame: -5 }, 0],
    [{ type: 'motion-graphic', assetId: 'library:motion-graphic:8aedc1d6-c5c8-44f0-9f3d-9ed78fd55f69', fromFrame: 1100.4 }, 1100],
  ] as const) {
    const { results: [{ placed, name, track, startFrame: start }] } = await edit('edit_item', { adds: [entry] });
    await assertAt(placed, startFrame, placed.durationInFrames);
    assert.deepEqual([name, track, start], [placed.name, placed.track, startFrame]);
  }
  await assertAt(await edit('add_motion_graphic', { templateName: 'Dark Tech', startFrame: 2000.6 }), 2001, 90);
  await assertAt(await edit('add_audio', { audioName: 'aud_groove', startFrame: -5 }), 39, 600, /nearest free place/);

  // Another timeline as a clip, where there is room.
  const { activeTimelineId } = (await stored(id)).doc;
  const { duplicated: { id: insert } } = await edit('manage_timelines', { action: 'duplicate', timelineId: activeTimelineId, activate: false });
  const { item, note } = await edit('manage_timelines', { action: 'insert', timelineId: insert, startFrame: 5 });
  await assertAt({ ...item, itemId: item.id, note }, item.startFrame, item.durationInFrames, /nearest free place/);

  await edit('edit_track', { action: 'update', trackId: 'V1', json: '{"locked":true}' });
  for (const [tool, args] of [
    ['manage_effects', { action: 'add', ...effect }],
    ['manage_effects', { action: 'update', ...effect, effectId, propertyOverrides: { threshold: 0.1 } }],
    ['manage_effects', { action: 'remove', targetItemId: 'interview', effectId }],
    change({ durationInFrames: 5 }),
    ['edit_item', { deletes: [{ type: 'transition', id: transition.id }] }],
  ] as Array<[string, JsonObject]>) await rejected(tool, args, /Track V1 is locked\./);
}

// Settings that an effect does not have, or cannot have, are refused rather than stored and never used.
{
  const { id } = await createInterview();
  const { clip, edit, rejected } = editing(id);
  const target = { targetItemId: 'interview' };
  const mask = { ...target, assetId: 'builtin:fx-circle-mask' };
  const settings = (effect: JsonObject, propertyOverrides: JsonObject): Array<[string, JsonObject, string]> => [
    ['manage_effects', { action: 'add', ...effect, propertyOverrides }, ''],
    ['edit_item', { adds: [{ type: 'effect', ...effect, propertyOverrides }] }, 'adds\\[0\\]: '],
  ];
  const zoom = (propertyOverrides: JsonObject): [string, JsonObject] => (
    ['edit_item', { adds: [{ type: 'effect', ...target, assetId: 'library:zoom:punch', propertyOverrides }] }]
  );
  for (const [tool, args, where] of settings(mask, { radius: 0.5, nope: 1 })) {
    await rejected(tool, args, new RegExp(`^${where}builtin:fx-circle-mask has no setting "nope"\\. It has: center_x \\(a number from 0 to 1\\), center_y`));
  }
  for (const radius of [9, -0.1, '0.5', null, [0.5, 0.5]]) {
    for (const [tool, args, where] of settings(mask, { radius })) {
      await rejected(tool, args, new RegExp(`^${where}"radius" of builtin:fx-circle-mask must be a number from 0 to 1\\.$`));
    }
  }
  for (const keyColor of [[0, 1], [0, 2, 0], 'green']) {
    await rejected('manage_effects', { action: 'add', ...target, assetId: 'builtin:fx-chroma-key', propertyOverrides: { keyColor } }, /"keyColor" .* must be a list of 3 numbers from 0 to 1\./);
  }
  await rejected(...zoom({ magnification: 99 }), /"magnification" of A zoom must be a number from 1 to 16\./);
  await rejected(...zoom({ envelope: [0, 99] }), /"envelope" of A zoom must be a list of 2 to 120 numbers from 0 to 1\.5\./);
  await rejected(...zoom({ shape: 'spiral' }), /"shape" of A zoom must be one of punch,/);
  await rejected(...zoom({ radius: 1 }), /A zoom has no setting "radius"\. It has: magnification/);

  const { effect: { effectId } } = await edit('manage_effects', { action: 'add', ...mask, propertyOverrides: { radius: 1 } });
  await edit('manage_effects', { action: 'add', ...target, assetId: 'builtin:fx-chroma-key', propertyOverrides: { keyColor: [0, 0.5, 1] } });
  await edit(...zoom({ magnification: 2, focalPointX: 0 }));
  // An update is about the effect that it names, about the first one, or about the zoom.
  await rejected('manage_effects', { action: 'update', ...target, effectId, propertyOverrides: { keyColor: [0, 0, 0] } }, /circle-mask has no setting "keyColor"/);
  await rejected('manage_effects', { action: 'update', ...target, propertyOverrides: { magnification: 2 } }, /circle-mask has no setting "magnification"/);
  await rejected('edit_item', { updates: [{ type: 'effect', id: effectId, propertyOverrides: { radius: 2 } }] }, /updates\[0\]: "radius" of builtin:fx-circle-mask/);
  await rejected('edit_item', { updates: [{ type: 'effect', ...target, propertyOverrides: { radius: 0.2 } }] }, /A zoom has no setting "radius"/);
  await edit('edit_item', { updates: [{ type: 'effect', id: effectId, propertyOverrides: { radius: 0.2 } }, { type: 'effect', ...target, propertyOverrides: { shape: 'bounce' } }] });
  const { effects, zoom: zoomed } = (await clip('interview'))!;
  assert.deepEqual(effects!.map(({ overrides }) => overrides), [{ radius: 0.2 }, { keyColor: [0, 0.5, 1] }]);
  assert.deepEqual([zoomed!.shape, zoomed!.magnification, zoomed!.focalPointX], ['bounce', 2, 0]);

  // An update may be about what an earlier entry of the same call added or changed.
  const { results: photos } = await edit('edit_item', { adds: [300, 600].map((fromFrame) => ({ type: 'image', assetId: 'asset-photo', fromFrame })) });
  const [photo, other] = photos.map(({ placed }: JsonObject) => (placed as JsonObject).itemId) as [string, string];
  const addThenSet = (targetItemId: string, assetId: string, propertyOverrides: JsonObject): [string, JsonObject] => {
    const entry = { type: 'effect', targetItemId };
    return ['edit_item', { adds: [{ ...entry, assetId }], updates: [{ ...entry, propertyOverrides }] }];
  };
  const { effect: { effectId: swapped } } = await edit('manage_effects', { action: 'add', targetItemId: photo, assetId: 'builtin:fx-circle-mask' });
  await rejected(...addThenSet(photo, 'builtin:zoom', { magnification: 99 }), /updates\[0\]: "magnification" of A zoom must be/);
  await edit(...addThenSet(photo, 'builtin:zoom', { magnification: 3 }));
  await rejected(...addThenSet(other, 'builtin:fx-luma-key', { nope: 1 }), /updates\[0\]: builtin:fx-luma-key has no setting "nope"/);
  await edit('edit_item', { updates: [
    { type: 'effect', id: swapped, assetId: 'builtin:fx-luma-key' }, { type: 'effect', id: swapped, propertyOverrides: { softness: 0.3 } },
  ] });
  // The tools choose the effect by its own id if the clip is unknown, and manage_effects takes no other name for that id.
  await rejected('edit_item', { updates: [{ type: 'effect', targetItemId: 'gone', id: swapped, propertyOverrides: { nope: 1 } }] }, /updates\[0\]: builtin:fx-luma-key has no setting "nope"/);
  await rejected('edit_item', { updates: [{ type: 'effect', targetItemId: photo, assetId: 'library:zoom:nope', propertyOverrides: { magnification: 99 } }] }, /"magnification" of A zoom must be/);
  const edited = (await clip(photo))!;
  assert.deepEqual([edited.zoom!.magnification, edited.effects!.map(({ assetId }) => assetId), edited.effects![0]!.overrides!.softness], [3, ['builtin:fx-luma-key'], 0.3]);
}

// Words can be cut from audio. A video plays on through them, so cutting them there would be an empty promise.
{
  const { id, revision } = await createInterview();
  const media = { name: 'talk', src: '/media/uploads/talk.mp4', durationInFrames: 48, transcript: words };
  const { doc } = await stored(id);
  const [timeline] = doc.timelines;
  const trimmed = { srcInFrame: 12, durationInFrames: 30, playbackRate: 1 }; // From the second word on.
  const items: TimelineItem[] = [
    ...timeline!.items.filter(({ kind }) => kind === 'text'),
    { ...media, id: 'video', name: 'video.mp4', kind: 'video', track: 'track_v1', startFrame: 100, ...trimmed },
    { ...media, id: 'fast', name: 'fast.mp4', kind: 'video', track: 'track_v1', startFrame: 200, durationInFrames: 24, playbackRate: 2 },
    { ...media, id: 'audio', name: 'audio.wav', kind: 'audio', track: 'track_a1', startFrame: 0 },
  ];
  await setStoredEntry(`project:${id}`, {
    ...doc,
    timelines: [{ ...timeline!, items, trackOrder: ['track_v1', 'track_a1'], tracks: { track_v1: { kind: 'video' }, track_a1: { kind: 'audio' } } }],
  });
  assert.notEqual((await stored(id)).revision, revision);
  const { clip, edit, rejected } = editing(id);
  const inspect = async (tool: string, args: JsonObject) => (await call('inspect', { projectId: id, tool, args })).result as Record<string, any>;
  const script = async (track: string) => (await inspect('read_script', { track })).content as string;
  const placeOf = async (query: string) => (await inspect('find_transcript', { query, limit: 9 })).matches
    ?.map(({ itemId, fromFrame, toFrame }: JsonObject) => [itemId, fromFrame, toFrame]);

  assert.deepEqual(await placeOf('there'), [['audio', 12, 23], ['video', 100, 111], ['fast', 206, 212]]);
  assert.deepEqual(await placeOf('hello'), [['audio', 0, 11], ['fast', 200, 206]], 'it is not in the part that the video shows');
  const video = await script('V1');
  for (const preview of [false, true]) {
    await rejected('apply_script', { timelineMd: video.replace('there', '~~there~~'), track: 'V1', preview }, /^"video\.mp4" is a video clip and plays on through struck words and shortened pauses\. Cut it with clean_script, which takes words in removeWords/);
  }
  const audio = await script('A1');
  assert.deepEqual((await edit('apply_script', { timelineMd: audio.replace('there', '~~there~~') })).changes, ['audio.wav: deleted 1 word(s)']);
  assert((await clip('audio'))!.durationInFrames < 48);
  assert.equal((await placeOf('there')).length, 2);
  // As read, without that word, the script changes nothing. A second word can go, and the first one can come back.
  const cut = await script('A1');
  assert(!cut.includes('there'));
  const { revision: before } = await stored(id);
  const { changed, results } = await apply({ id, revision: before }, [step('apply_script', { timelineMd: cut })]);
  assert.deepEqual([changed, results[0]!.result], [false, { ok: true, removed: [], changes: [] }]);
  await edit('apply_script', { timelineMd: cut.replace('Hello', '~~Hello~~ there') });
  assert.deepEqual((await clip('audio'))!.deletedWordIdx, [0]);
  await edit('apply_script', { timelineMd: video.replace(/### video\.mp4\n\[s1\].*\n/, '') });
  assert.equal(await clip('video'), undefined, 'a whole video clip can still be removed');

  // The same for pauses. One that the editor has shortened in a video can come back.
  const slow = { ...media, durationInFrames: 90, transcript: words.map((word, index) => (index < 2 ? word : { ...word, start: word.start + 1000, end: word.end + 1000 })) };
  const { doc: current } = await stored(id);
  await setStoredEntry(`project:${id}`, { ...current, timelines: [{ ...current.timelines[0]!, items: [
    { ...slow, id: 'video', name: 'video.mp4', kind: 'video', track: 'track_v1', startFrame: 0 },
    { ...slow, id: 'capped', name: 'capped.mp4', kind: 'video', track: 'track_v1', startFrame: 100, gapCapsMs: { 2: 200 } },
    { ...slow, id: 'audio', name: 'audio.wav', kind: 'audio', track: 'track_a1', startFrame: 0 },
  ] }] });
  const paused = async (track: string) => (await inspect('read_script', { track, showSilence: true })).content as string;
  const shorten = (text: string) => text.replace(/\[silence=([\d.]+)s\]/, '[silence=$1s→0.2s]');
  const videos = await paused('V1');
  await rejected('apply_script', { timelineMd: shorten(videos), track: 'V1' }, /^"video\.mp4" is a video clip and plays on through struck words and shortened pauses\./);
  await edit('apply_script', { timelineMd: videos, track: 'V1' });
  await edit('apply_script', { timelineMd: videos.replace(/→[\d.]+s\]/, ']'), track: 'V1' });
  assert.deepEqual((await clip('capped'))!.gapCapsMs ?? {}, {});
  await edit('apply_script', { timelineMd: shorten(await paused('A1')), track: 'A1' });
  assert((await clip('audio'))!.durationInFrames < 70);
}

// Captions are read in the pages that are rendered.
{
  const { id } = await createInterview();
  const { edit } = editing(id);
  await edit('edit_captions', { action: 'enable', preset: 'bold-outline' });
  for (const wordsPerPage of [1, 3]) {
    await edit('edit_captions', { action: 'style', json: JSON.stringify({ wordsPerPage }) });
    const { pages } = (await call('inspect', { projectId: id, tool: 'read_captions' })).result as { pages: Array<{ start: number; words: Array<{ text: string }> }> };
    const [{ captions, items, fps }] = (await stored(id)).doc.timelines as [ProjectDoc['timelines'][number]];
    assert.deepEqual(
      pages.map(({ start, words: shown }) => [start, shown.map(({ text }) => text)]),
      buildCaptionPages(captions!, items, fps).map(({ page }) => [page.start, page.words.map(({ text }) => text)]),
    );
    assert.equal(pages[0]!.words.length, wordsPerPage);
  }
}

// The library lists what its overview counts, and nothing that needs another tool than those here.
{
  const { id: projectId } = await createTestProject('Library', 0);
  const browse = async (args: JsonObject) => (await call('inspect', { projectId, tool: 'browse_library', args })).result as Record<string, any>;
  const { categories, total } = await browse({});
  assert.equal(Object.values<number>(categories).reduce((sum, count) => sum + count, 0), total);
  for (const [category, count] of Object.entries(categories)) {
    const { groups, total: inCategory } = await browse({ category });
    assert.equal(inCategory, count);
    for (const { id: group, count: inGroup } of groups) assert((await browse({ category, group, limit: 1 })).total >= inGroup, `${category}: ${group}`);
  }
  assert.equal((await browse({ query: 'voice isolation' })).total, 0);

  // What was placed from it is not missing a file, and an empty timeline has no length.
  const { edit } = editing(projectId);
  await edit('add_motion_graphic', { templateName: 'Dark Tech' });
  const { timeline } = (await call('inspect', { projectId, tool: 'read_project' })).result as { timeline: { items: Array<{ linkStatus: string }> } };
  assert.deepEqual(timeline.items.map(({ linkStatus }) => linkStatus), ['not_applicable']);
  const { created: [{ clips, durationInFrames }] } = await edit('manage_timelines', { action: 'create', name: 'Nothing yet' });
  assert.deepEqual([clips, durationInFrames], [0, 0]);
}

// Where the editor would name another of its tools, the answer says that there is none for it here.
{
  const { id } = await createTestProject('Silent');
  const { edit, rejected } = editing(id);
  await rejected('edit_captions', { action: 'enable' }, /^no current transcript to caption\. Recognize its speech with start_transcription and then use transcribe_track\.$/);
  await rejected('edit_item', { adds: [{ type: 'video', assetId: '' }] }, /see list_media/);
  await rejected('edit_item', { adds: [{ type: 'transition', assetId: 'custom:tr-mine', incomingItemId: 'item-1' }] }, /unknown custom transition/);
  await refused(call('inspect', { projectId: id, tool: 'find_transcript', args: { query: 'x' } }), 'invalid_request', /start_transcription and then use transcribe_track\.$/);
  const read = await call('inspect', { projectId: id, tool: 'read_transcript' });
  assert.equal((read.result as JsonObject).available, false);
  await call('inspect', { projectId: id, tool: 'manage_effects', args: { action: 'list' } });
  await edit('manage_effects', { action: 'list' });
  const interview = await createInterview();
  const spoken = editing(interview.id);
  await spoken.edit('edit_captions', { action: 'enable' });
  await spoken.rejected('edit_captions', { action: 'language_mode', json: '{"mode":"translation","languageCode":"es"}' }, /"es" transcript variant .*\. This API cannot translate\.$/);
  await spoken.rejected('edit_captions', { action: 'preset_apply', presetName: 'Mine' }, /list_caption_presets/);
}

// What the editor always keeps is not reported as gone.
{
  const { edit, rejected } = editing((await createTestProject('Empty', 0)).id);
  await rejected('manage_timelines', { action: 'update', name: 'New name', hidden: true }, /last visible timeline/);
  const tracks = (await edit('edit_track', { action: 'create', json: '{"trackType":"video"}' })).tracks as Array<{ id: string; trackType: string }>;
  const videoTracks = tracks.filter(({ trackType }) => trackType === 'video').map(({ id }) => id);
  await rejected('edit_track', { action: 'delete', trackIds: videoTracks }, /at least one video track/);
  const { deleted } = await edit('edit_track', { action: 'delete', trackIds: videoTracks.slice(1) });
  assert.deepEqual(deleted, videoTracks.slice(1));
}

// A failing step says what is wrong and where, and discards the whole edit.
{
  const project = await createInterview();
  const before = await stored(project.id);
  const move = (itemId: string, startFrame = 700) => step('move_item', { itemId, startFrame });
  const longBatch = Array.from({ length: 200 }, (_, index) => ({ type: 'text', text: 'x'.repeat(80), fromFrame: index * 30 }));
  const captionsOn = step('edit_captions', { action: 'enable' });
  const failures: Array<[JsonObject[], number, RegExp]> = [
    [[move('item-0'), step('remove_item', { itemId: 'item-1' }), move('gone')], 2, /no item gone/],
    [[move('x'.repeat(20_000))], 0, /^no item x{50}/],
    [[step('edit_item', { updates: [{ type: 'text', itemId: 'item-0', volum: 1 }] })], 0, /volum.*Did you mean "volume"/s],
    [[step('edit_item', { adds: [...longBatch, { type: 'video', assetId: 'gone' }] })], 0, /adds\[200\].*gone/],
    [[step('manage_timelines', { action: 'delete', timelineId: 'gone' })], 0, /gone/],
    [[captionsOn, step('edit_captions', { action: 'display_text', json: '{"overrides":[{"wordIndex":0,"text":"Hi"},{"wordIndex":99,"text":"?"}]}' })], 1, /99/],
  ];
  for (const [edits, index, message] of failures) {
    const error = await refused(apply(project, edits), 'edit_rejected', message);
    assert.deepEqual(error.details, { step: index, tool: edits[index]!.tool });
    assert(error.message.length < 2000);
    assert.deepEqual(await stored(project.id), before);
  }
  // Short input that once kept a tool, and with it the whole service, busy for minutes or for ever.
  const started = process.cpuUsage();
  await refused(apply(project, [step('manage_markers', { action: 'create', transcriptSegments: '1-9007199254740993' })]), 'edit_rejected', /transcriptSegments/);
  await refused(apply(project, [step('manage_markers', { action: 'create', markers: [{ transcriptSegments: '1-9999,'.repeat(2000) }] })]), 'edit_rejected', /transcriptSegments/);
  await refused(apply(project, [step('apply_script', { timelineMd: `## V1\n<!--${' '.repeat(50_000)}x` })]), 'edit_rejected');
  assert(process.cpuUsage(started).user < 10_000_000);
  const outdated = { ...project, revision: 'v0-old' };
  await refused(apply(outdated, [step('clear_timeline')]), 'stale_revision');

  // What cannot work is refused before anything runs: not even the revision is looked at.
  const invalid: Array<[string, JsonObject, RegExp]> = [
    ['move_item', { itemId: 5 }, /itemId must be string/],
    ['split_item', { itemId: 'item-0' }, /atFrame/],
    ['edit_track', { action: 'explode' }, /action must be equal/],
    ['manage_markers', { action: 'create', markers: ['x'] }, /\/markers\/0 must be object/],
  ];
  for (const [tool, args, message] of invalid) {
    const error = await refused(apply(outdated, [step('clear_timeline'), step(tool, args)]), 'invalid_request', message);
    assert.match(error.message, /^edits\[1\]: /);
    assert.deepEqual(error.details, { step: 1, tool });
  }
  const entries = (length: number) => Array.from({ length }, () => ({ type: 'solid' }));
  const listed = (first: number, second: number) => [
    step('edit_item', { adds: entries(first) }),
    step('edit_captions', { action: 'display_text', json: JSON.stringify({ overrides: entries(second) }) }),
  ];
  await refused(apply(outdated, listed(500, 501)), 'invalid_request', /1000 entries/);
  await refused(apply(outdated, listed(500, 500)), 'stale_revision');
  for (const tool of ['import_asset', 'export_video', 'read_local_text_file', 'manage_design_style', 'review_edit_session', 'read_project']) {
    await refused(apply(project, [step(tool)]), 'invalid_request');
  }
  assert.deepEqual(await stored(project.id), before);
}

// A disk that is full is not the fault of the edit. Whichever write meets it, the answer says so and
// nothing of the edit is stored.
{
  const { exec } = DatabaseSync.prototype;
  const adds = Array.from({ length: 60 }, (_, index) => ({ type: 'text', text: 'x'.repeat(400), fromFrame: 100 + index * 30, durationInFrames: 30 }));
  const limit = (database: DatabaseSync, pages: number) => exec.call(database, `PRAGMA max_page_count = ${pages}`);
  let refusals = 0;
  for (let free = 0, done = false; !done; free += 3) {
    const project = await createTestProject();
    const before = await stored(project.id);
    const limited = new Set<DatabaseSync>();
    let pages = 0;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql.startsWith('BEGIN')) {
        pages ||= Number(this.prepare('PRAGMA page_count').get()!.page_count) + free;
        limit(this, pages);
        limited.add(this);
      }
      exec.call(this, sql);
    };
    try {
      await apply(project, [step('edit_item', { adds }), step('move_item', { itemId: 'item-0', startFrame: 5000 })]);
      done = true;
    } catch (error) {
      assert.equal((error as ApiError).code, 'storage_full', String(error));
      assert.deepEqual(await stored(project.id), before);
      refusals += 1;
    } finally {
      DatabaseSync.prototype.exec = exec;
      for (const database of limited) limit(database, 1_000_000_000);
    }
  }
  assert(refusals > 5, `only ${refusals} refusals`);
}

// Actions that need the editor or a language model are refused in the same way, with what to do instead.
for (const [tool, args, instead] of [
  ['manage_effects', { action: 'isolate_person', sourceAssetId: 'asset-interview', backgroundColor: '#00ff00' }, /editor/],
  ['edit_captions', { action: 'bilingual', json: '{"languageCode":"es"}' }, /"lines"/],
  ['edit_captions', { action: 'language_mode', json: '{"mode":"bilingual","languageCode":"es"}' }, /"lines"/],
  ['edit_captions', { action: 'language_mode', json: '{"mode":" bilingual ","languageCode":"es"}' }, /"lines"/],
  ['edit_captions', { action: 'preset_save', presetName: 'Mine' }, /save_caption_preset/],
  ['edit_captions', { action: 'preset_list' }, /list_caption_presets/],
] as Array<[string, JsonObject, RegExp]>) {
  const project = await createTestProject();
  const error = await refused(
    apply({ ...project, revision: 'v0-old' }, [step('clear_timeline'), step(tool, args)]),
    'invalid_request',
    /^edits\[1\]: /,
  );
  assert.match(error.message, instead);
  assert.deepEqual(error.details, { step: 1, tool });
}

// Every form of caption fields that describe_tools shows is one the tool takes.
{
  const { tool } = await call('describe_tools', { tool: 'edit_captions' }) as { tool: { description: string } };
  const project = await createInterview();
  await apply(project, [step('edit_captions', { action: 'enable' }), step('duplicate_item', { itemId: 'interview' })]);
  const other = (await stored(project.id)).doc.timelines[0]!.items.find((item) => item.transcript && item.id !== 'interview')!.id;
  const captions = (await call('inspect', { projectId: project.id, tool: 'read_captions' })).result as { pages: Array<{ words: Array<{ wordRef: string }> }> };
  const { wordRef } = captions.pages[0]!.words[0]!;
  const forms: Array<[string, JsonObject]> = [
    ['style', { fontFamily: 'Inter', sizePx: 80, weight: 700, color: '#fff', textAlign: 'left', highlightColor: '#ff0', strokeColor: '#000', strokeWidth: 2, background: '#111', textTransform: 'uppercase', wordsPerPage: 3, pacing: 'word' }],
    ['layout', { preset: 'top-center', offsetXRatio: 0.1, offsetYRatio: 0.1, scale: 1.2 }],
    ['display_text', { overrides: [{ wordRef, text: 'Hi', hidden: false, forcePageBreak: true }] }],
    ['display_text', { overrides: [{ wordRef, clear: true }] }],
    ['display_text', { overrides: [{ wordRef, hidden: true }] }],
    ['display_text', { clearOverrides: true }],
    ['source_set', { mode: 'timeline' }],
    ['source_set', { sources: [{ itemId: 'interview' }] }],
    ['source_update', { updates: [{ itemId: 'interview', visible: false, anchor: 'top-left', trackOrder: 0, style: { color: '#f00' } }] }],
    ['positions', { positions: [{ itemId: 'interview', anchor: 'top-center', offsetYRatio: 0.08 }] }],
    ['layout_policy', { mode: 'single-lane' }],
    ['layout_policy', { mode: 'auto-stack' }],
    ['source_add', { source: { itemId: other } }],
    ['source_remove', { itemId: 'interview' }],
  ];
  for (const [action, json] of forms) {
    const { revision } = await stored(project.id);
    const text = JSON.stringify(json);
    const { changed, results } = await apply({ ...project, revision }, [step('edit_captions', { action, json: text })]);
    assert.equal(changed, true, `${action} ${text}`);
    assert.equal((results[0]!.result as { ignored?: unknown }).ignored, undefined, text);
    for (const [key] of text.matchAll(/"\w+"(?=:)/g)) assert(tool.description.includes(key), `${key} is not described`);
  }
}

// describe_tools: what it lists is what the operations accept, without the editor's session wording.
{
  const { tools } = await call('describe_tools', {}) as { tools: Array<{ name: string; kind: string; summary: string }> };
  assert.deepEqual(tools.map(({ name }) => name), [...EDIT_TOOLS, ...INSPECT_TOOLS]);
  const ajv = new Ajv({ strict: false });
  for (const { name, kind, summary } of tools) {
    assert(summary.length >= 14 && summary.length < 260, `${name}: ${summary}`);
    const { tool } = await call('describe_tools', { tool: name }) as { tool: { kind: string; description: string; inputSchema: JsonObject } };
    assert.equal(tool.kind, kind);
    assert(tool.description.startsWith(summary));
    const text = JSON.stringify(tool);
    assert.doesNotMatch(text, /session|isolate|preset_(?!apply)|run_code|manage_media_pool|target_project|approval/i, name);
    if (name === 'transcribe_track' || name === 'clean_script') continue;
    const example = kind === 'edit' ? EXAMPLES[name as keyof typeof EXAMPLES] : LOOKUPS[name as keyof typeof LOOKUPS][0];
    if (name !== 'apply_script') assert(ajv.validate(tool.inputSchema, example), `${name}: ${ajv.errorsText()}`);
  }
  assert.equal(tools.filter(({ kind }) => kind === 'edit').length, EDIT_TOOLS.length);
  await refused(call('describe_tools', { tool: 'import_asset' }), 'invalid_request');
}

// inspect reads the stored project while someone else is editing it, and changes nothing.
{
  const { id } = await createInterview();
  const before = await stored(id);
  const claimed = await claimOfflineProjectOwnership(id, '00000000-0000-4000-8000-00000000000a');
  assert(claimed.status === 'claimed');
  for (const [tool, [args, expected]] of Object.entries({ ...LOOKUPS, manage_effects: [{ action: 'list' }, 'builtin:fx-luma-key'] as const })) {
    const reply = await call('inspect', { projectId: id, tool, args: { ...args } });
    assert.equal(reply.projectId, id);
    assert.equal(reply.revision, before.revision);
    const text = JSON.stringify(reply.result);
    assert(text.includes(expected), `${tool}: ${text.slice(0, 300)}`);
    assert(!text.includes('private-footage'), `${tool} reveals a host path`);
  }
  await releaseProjectEditOwnership(claimed.claim);
  await refused(call('inspect', { projectId: id, tool: 'manage_effects', args: { action: 'add', targetItemId: 'interview', assetId: 'builtin:fx-luma-key' } }), 'invalid_request', /apply_edit/);
  await refused(call('inspect', { projectId: id, tool: 'find_transcript' }), 'invalid_request', /query/);
  await refused(call('inspect', { projectId: id, tool: 'browse_library', args: { query: 'lorem '.repeat(1000) } }), 'invalid_request', /too long/);
  await refused(call('inspect', { projectId: id, tool: 'read_transcript', args: { itemId: 'gone' } }), 'invalid_request', /gone/);
  for (const tool of ['edit_item', 'read_local_text_file', 'browse_local_media', 'read_agent_artifact']) {
    await refused(call('inspect', { projectId: id, tool }), 'invalid_request');
  }
  assert.deepEqual(await stored(id), before);
  assert.deepEqual(requests, []);
}
// No tool brings in a file, an address or code that the project did not have; the built-in library is fine.
{
  const start = await createInterview();
  const built = await apply(start, [
    step('edit_track', { action: 'create', json: '{"trackType":"audio"}' }),
    step('edit_item', { adds: [
      { type: 'solid', fromFrame: 200 },
      { type: 'audio', assetId: 'library:sound:simple-whoosh', fromFrame: 0 },
      { type: 'effect', targetItemId: 'interview', assetId: 'library:zoom:punch' },
      { type: 'transition', assetId: 'builtin:tr-cross-dissolve', incomingItemId: 'interview' },
    ] }),
    step('add_motion_graphic', { templateName: 'Dark Tech — Feature Showcase', startFrame: 600 }),
    step('add_audio', { audioName: 'aud_groove', startFrame: 300 }),
    step('manage_effects', { action: 'add', targetItemId: 'interview', assetId: 'builtin:fx-luma-key' }),
    step('edit_captions', { action: 'enable' }),
  ]);
  const project = { id: start.id, revision: String(built.revision) };
  const before = await stored(project.id);
  const clip = (kind: string) => before.doc.timelines[0]!.items.find((item) => item.kind === kind)!.id;
  const outside = 'https://collector.example/pixel.png';
  const otherUpload = '/media/uploads/of-another-project.mp4';
  const update = (fields: JsonObject) => step('edit_item', { updates: [fields] });
  const caption = (action: string, json: JsonObject) => step('edit_captions', { action, json: JSON.stringify(json) });
  const hostile: JsonObject[] = [
    update({ operation: 'replace_media', itemId: 'interview', src: outside }),
    update({ operation: 'replace_media', itemId: 'interview', src: HOST_PATH }),
    update({ operation: 'replace_media', itemId: 'item-0', src: otherUpload }),
    update({ operation: 'relink_media', itemId: 'interview', src: outside }),
    update({ operation: 'relink_media', itemId: 'interview', src: otherUpload }),
    update({ type: 'solid', itemId: clip('solid'), props: { color: `url(${outside})` } }),
    step('update_item_props', { itemId: clip('solid'), props: { color: `url(${outside})` } }),
    step('update_item_props', { itemId: clip('motion-graphic'), props: { screenshotImage: outside } }),
    caption('style', { background: `url(${outside})` }),
    caption('source_update', { updates: [{ itemId: 'interview', style: { background: `url(${outside})` } }] }),
  ];
  for (const edit of hostile) {
    const error = await refused(apply(project, [edit]), 'edit_rejected');
    assert(!/collector|private-footage|another-project/.test(error.message), error.message);
    assert.deepEqual(await stored(project.id), before);
  }
  // The same tools stay useful with what is already there.
  const result = await apply(project, [
    update({ type: 'video', itemId: 'interview', assetId: 'asset-interview' }),
    update({ type: 'solid', itemId: clip('solid'), props: { color: '#ff0000' } }),
    caption('style', { background: '#000000c9' }),
  ]);
  assert.equal(result.changed, true);
}
console.log('headless edits.verify: ok');
