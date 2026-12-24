// Saved caption looks, and a second language written by the caller.
import { clipOf, narrated, recording, spoken } from './test-narration.ts';
import { contextFor, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { ProjectCaptionPreset } from './caption-presets.ts';
import { createDispatcher } from './dispatch.ts';
import { captionPresetOperations } from './operations/caption-presets.ts';

const WORDS = spoken('Hello 0-10, there 12-20, friend. 22-40, How 90-100, are 102-110, you? 112-130, Good 200-210, bye. 212-230');
const voice = recording(WORDS, 'audio');
const project = () => narrated([voice], [clipOf(voice, { transcript: WORDS, transcriptGenerationId: 'generation', durationInFrames: 230 })]);
const json = (value: unknown) => JSON.stringify(value);

// A look is saved once and used again, in this project and by full id or name only.
{
  const { id, call, edit, rejected, timeline } = await project();
  const captions = async () => (await timeline()).tracks!.track_c1?.captions ?? (await timeline()).captions!;
  const presets = async () => (await call('list_caption_presets', {}, 'read')).presets as ProjectCaptionPreset[];
  await refused(call('save_caption_preset', { name: 'Loud' }), 'invalid_request', /action=enable first/);
  await edit('edit_captions', { action: 'enable', preset: 'netflix' });
  await edit('edit_captions', { action: 'style', json: json({ color: '#ff0000', wordsPerPage: 2 }) });
  await edit('edit_captions', { action: 'animation', motionPreset: 'pop' });
  const loud = await captions();
  const { preset } = await call('save_caption_preset', { name: ' Loud ' }) as { preset: ProjectCaptionPreset };
  assert.deepEqual([preset.name, preset.template, preset.motionPreset, preset.styleOverride], ['Loud', 'netflix', 'pop', loud.styleOverride]);
  await refused(call('save_caption_preset', { name: 'Loud' }), 'conflict', /already has a caption preset "Loud"/);

  await edit('edit_captions', { action: 'template', templatePreset: 'plain' });
  await edit('edit_captions', { action: 'style', json: json({ color: '#00ff00' }) });
  await edit('edit_captions', { action: 'animation', motionPreset: 'none' });
  await rejected('edit_captions', { action: 'preset_apply', presetId: preset.id.slice(0, 8) }, /list_caption_presets/);
  const { applied } = await edit('edit_captions', { action: 'preset_apply', presetName: 'Loud' });
  assert.equal(applied, 'Loud');
  assert.deepEqual(await captions(), loud);

  // A look without motion takes away the motion that is there.
  const still = await project();
  await still.edit('edit_captions', { action: 'enable' });
  await still.call('save_caption_preset', { name: 'Still' });
  await still.edit('edit_captions', { action: 'animation', motionPreset: 'pop' });
  await still.edit('edit_captions', { action: 'preset_apply', presetName: 'Still' });
  assert.equal((await still.inspect('read_captions')).motionPreset, 'none');

  // It is on disk: a new process finds it.
  const script = `const { captionPresets } = await import(${json(new URL('./caption-presets.ts', import.meta.url).href)});
    console.log(JSON.stringify(await captionPresets.list(${json(id)})));`;
  const afterRestart = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' }));
  assert.deepEqual(afterRestart, [JSON.parse(json({ ...preset, projectId: id }))]);

  // Another project has presets of its own.
  const other = await project();
  await other.edit('edit_captions', { action: 'enable' });
  assert.deepEqual((await other.call('list_caption_presets', {}, 'read')).presets, []);
  await other.rejected('edit_captions', { action: 'preset_apply', presetId: preset.id }, /list_caption_presets/);
  await refused(other.call('delete_caption_preset', { presetId: preset.id }), 'not_found');
  const { dispatch } = createDispatcher(captionPresetOperations);
  await refused(dispatch('list_caption_presets', { projectId: id }, contextFor(principal(['read'], other.id))), 'forbidden');
  await refused(call('save_caption_preset', { name: 'Mine' }, 'read'), 'forbidden');

  const { preset: quiet } = await call('save_caption_preset', { name: 'Quiet' }) as { preset: ProjectCaptionPreset };
  await refused(call('rename_caption_preset', { presetId: quiet.id, name: 'Loud' }), 'conflict');
  await call('rename_caption_preset', { presetId: quiet.id, name: 'Calm' });
  assert.deepEqual((await presets()).map(({ name }) => name).sort(), ['Calm', 'Loud']);
  await call('delete_caption_preset', { presetId: preset.id });
  assert.deepEqual((await presets()).map(({ name }) => name), ['Calm']);
  await refused(call('rename_caption_preset', { presetId: preset.id, name: 'Back' }), 'not_found');
  assert.deepEqual(await captions(), loud, 'captions with the look of a deleted preset keep it');
}

// The caller translates what the captions show, line by line, and each line gets the time of its own.
{
  const { edit, inspect, rejected, timeline } = await project();
  await edit('edit_captions', { action: 'enable' });
  await edit('edit_captions', { action: 'style', json: json({ wordsPerPage: 3 }) });
  const { pages, secondLanguage } = await inspect('read_captions');
  assert.deepEqual(secondLanguage, { languageCode: null, stale: false, lines: ['Hello there friend.', 'How are you?', 'Good bye.'] });
  const bilingual = (lines: unknown) => ({ action: 'bilingual', json: json({ languageCode: 'es', lines }) });
  const lines = ['Hola, amigo.', '¿Cómo estás?', ' Adiós. '];
  await rejected('edit_captions', bilingual(lines.slice(1)), /lines has 2 entries, but the captions show 3 lines, .*"How are you\?"/);
  await rejected('edit_captions', bilingual(['a', 2, 'c']), /list of texts/);
  await rejected('edit_captions', bilingual('a'), /list of texts/);
  const answer = await edit('edit_captions', bilingual(lines));
  assert.deepEqual([answer.changed, answer.languageCode, answer.lines], [true, 'es', 3]);
  const translation = async () => (await inspect('read_captions')).secondLanguage;
  assert.deepEqual(await translation(), { ...secondLanguage, languageCode: 'es', translated: ['Hola, amigo.', '¿Cómo estás?', 'Adiós.'] });
  const state = await timeline();
  const { translation: cues } = Object.values(state.tracks!).find(({ captions } = {} as never) => captions)?.captions ?? state.captions!;
  assert.deepEqual(cues!.map(({ start, end }) => [start, end]), pages.map(({ start, end }: { start: number; end: number }) => [start, end]));
  // The older name of the action takes them too.
  await edit('edit_captions', { action: 'language_mode', json: json({ mode: 'bilingual', languageCode: 'fr', lines: ['a', 'b', 'c'] }) });
  assert.equal((await translation()).languageCode, 'fr');
  // A word that is hidden is in no line, although read_captions lists it.
  await edit('edit_captions', { action: 'display_text', json: json({ overrides: [{ wordRef: pages[2].words[0].wordRef, hidden: true }] }) });
  assert.deepEqual((await translation()).lines, ['Hello there friend.', 'How are you?', 'bye.']);
  await edit('move_item', { itemId: 'voice', startFrame: 50 });
  assert.equal((await translation()).stale, true);
  await edit('edit_captions', { action: 'source_set', json: json({ sources: [{ itemId: 'voice' }] }) });
  await rejected('edit_captions', bilingual(lines), /show no second language/);
}
console.log('headless caption-presets.verify: ok');
