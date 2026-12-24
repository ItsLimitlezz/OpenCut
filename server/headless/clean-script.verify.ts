import { clipOf, FPS, heardFrames, narrated, recording, spoken } from './test-narration.ts';
import { refused } from './test-library.ts';
import assert from 'node:assert/strict';
import type { TimelineItem } from '../../src/editor/types.ts';
import { msToFrame, type TranscriptWord } from '../../src/transcript/types.ts';

// A filler, a pause of 60 frames, and a sentence that is started twice.
const WORDS = spoken('Um 10-20, press 25-35, the 35-45, red 45-60, press 70-80, the 80-90, red 90-105, button 105-120, now 180-200, uh 200-201, done 230-250');
const TEXT = 'press the red press the red button now done';
const film = { ...recording(WORDS, 'video') };
const voice = recording(WORDS, 'audio');
const withWords = (fields: Partial<TimelineItem> = {}) => ({ transcript: WORDS, transcriptGenerationId: 'generation', ...fields });

/** The parts of the recording that are heard, as "from-to" in frames. */
function heard(clips: readonly TimelineItem[]): string {
  const parts: Array<[number, number]> = [];
  for (const [, source] of clips.flatMap(heardFrames)) {
    const last = parts.at(-1);
    if (last?.[1] === source) last[1] += 1;
    else parts.push([source, source + 1]);
  }
  return parts.map((part) => part.join('-')).join(' ');
}

const REMOVE_FIRST_TAKE = (itemId: string) => [{ itemId, from: 1, to: 4 }];

// A sound: words and pauses go, the next clip moves up, and the clip on another track stays.
{
  const project = await narrated([voice], [
    clipOf(voice, withWords({ durationInFrames: 240 })),
    clipOf(voice, { id: 'next', startFrame: 270, durationInFrames: 10 }),
    clipOf(voice, { id: 'music', track: 'track_a2', src: '/media/uploads/music', sourceAssetId: undefined, startFrame: 100 }),
  ]);
  const args = { only: 'fillers,silence', silence: 'compress:500', removeWords: REMOVE_FIRST_TAKE('voice') };
  const { revision } = await project.stored();
  const preview = await project.edit('clean_script', { ...args, dryRun: true });
  assert.deepEqual([preview.changed, preview.dryRun, (await project.stored()).revision], [false, true, revision]);
  const seen = await project.inspect('clean_script', { ...args, dryRun: true });
  assert.deepEqual({ ...seen, changed: false }, preview, 'who may only read gets the same preview');

  const answer = await project.edit('clean_script', args);
  assert.deepEqual(answer.clips, [{
    itemId: 'voice',
    name: 'voice.wav',
    removedWords: [
      { from: 0, to: 1, text: 'Um', reason: 'filler' },
      { from: 1, to: 4, text: 'press the red', reason: 'removeWords' },
      { from: 9, to: 10, text: 'uh', reason: 'filler' },
    ],
    pauses: [{ beforeWord: 8, wasMs: 2000, nowMs: 500 }],
    removedFrames: 135,
    pieces: [{ itemId: 'voice', startFrame: 0, durationInFrames: 105 }],
  }]);
  assert.deepEqual(answer.moved, [{ itemId: 'next', startFrame: 135 }], 'the gap of 30 frames before it stays');
  const { clips: [{ pieces, ...told }], ...rest } = answer;
  const { clips: [{ pieces: count, ...foretold }], ...restBefore } = preview;
  assert.deepEqual([count, foretold], [1, told]);
  assert.deepEqual({ ...restBefore, dryRun: false, changed: true }, rest);
  assert.equal(pieces.length, 1);
  const clips = await project.items();
  assert.equal(heard(clips.filter(({ id }) => id === 'voice')), '70-127 172-200 230-250');
  assert.equal(clips.find(({ id }) => id === 'music')!.startFrame, 100);
}

// A video is really cut, at the same words, and its captions are only what is left.
{
  const project = await narrated([film], [
    clipOf(film, withWords()),
    clipOf(film, { id: 'next', startFrame: 300, srcInFrame: 0, durationInFrames: 10 }),
  ]);
  const args = { only: 'fillers,silence', silence: 'compress:500', removeWords: REMOVE_FIRST_TAKE('film') };
  await project.edit('edit_captions', { action: 'enable' });
  const preview = await project.inspect('clean_script', { ...args, dryRun: true });
  const { clips: [clip], moved, changed } = await project.edit('clean_script', args);
  assert.equal(changed, true);
  // "uh" is shorter than the two frames that a cut needs, but the pause beside it goes with it.
  const clips = await project.items();
  const pieces = clips.filter(({ id }) => id !== 'next');
  // The silence before the first word and after the last one is part of the picture.
  assert.equal(heard(pieces), '0-10 70-127 172-200 230-300');
  assert.deepEqual(clip.pieces, pieces.map(({ id, startFrame, durationInFrames }) => ({ itemId: id, startFrame, durationInFrames })));
  assert.deepEqual([clip.removedFrames, clip.notCut, pieces[0]!.id], [135, undefined, 'film']);
  assert.deepEqual([preview.clips[0].removedFrames, preview.clips[0].pieces], [135, 4]);
  assert.deepEqual(moved, [{ itemId: 'next', startFrame: 165 }]);
  assert.equal(await project.captions(), 'press@10 the@20 red@30 button@45 now@75 done@95');
  const { pages } = await project.inspect('read_captions');
  assert.equal(pages.flatMap(({ words }: { words: Array<{ text: string }> }) => words.map(({ text }) => text)).join(' '), 'press the red button now done');
  // Captions that are turned on only now need every piece as their source.
  await project.edit('edit_captions', { action: 'source_set', json: '{"mode":"clear"}' });
  await project.edit('edit_captions', { action: 'source_set', json: '{"mode":"timeline"}' });
  assert.equal((await project.inspect('read_captions')).pages.length, pages.length);
  const again = await project.edit('clean_script', { track: 'V1', only: 'fillers,silence', silence: 'compress:500' });
  assert.equal(again.changed, false, 'there is nothing left to clean');
}

// It can be proposed too. What is approved is exactly what was proposed, down to the ids of the new clips.
{
  const { call, items, stored } = await narrated([film], [clipOf(film, {})]);
  const { revision } = await stored();
  const { proposal } = await call('propose_edit', {
    expectedRevision: revision, summary: 'Clean the narration', edits: [{ tool: 'transcribe_track', args: { track: 'V1' } }, { tool: 'clean_script', args: { track: 'V1' } }],
  }, 'propose') as { proposal: { id: string; resultRevision: string } };
  assert.equal((await stored()).revision, revision);
  await call('approve_proposal', { proposalId: proposal.id }, 'review');
  assert.equal((await stored()).revision, proposal.resultRevision);
  assert.equal(heard(await items()), '0-10 25-200 230-300');
}

// Beginnings that are said again are only pointed at, with the numbers to remove them.
for (const asset of [voice, film]) {
  const project = await narrated([asset], [clipOf(asset, withWords())]);
  const [track, id] = [asset === film ? 'V1' : 'A1', asset.id];
  const take = { text: 'press the red', saidAgain: 'press the red', removeWords: REMOVE_FIRST_TAKE(id) };
  const { retakes } = await project.inspect('clean_script', { track, dryRun: true });
  assert.deepEqual(retakes, [take]);
  // After a cut, the numbers are those of the pieces, so that they can be sent as they are.
  const cleaned = await project.edit('clean_script', { track });
  assert.deepEqual(cleaned.retakes, [{ ...take, removeWords: cleaned.retakes[0].removeWords }]);
  assert.match(await project.captions(), /^press@\d+ the@\d+ red@\d+ press@\d+ the/);
  const { clips, retakes: left } = await project.edit('clean_script', { removeFillers: false, removeWords: cleaned.retakes[0].removeWords });
  assert.equal(clips.length, 1);
  assert.equal(clips[0].removedWords[0].text, 'press the red');
  assert.deepEqual(left, []);
  assert.equal((await project.captions()).replaceAll(/@\d+/g, ''), TEXT.replace('press the red ', ''));
}

// With removeFillers=false only the named words go. Unlike in the editor, pauses that were shortened stay short.
{
  const project = await narrated([voice], [clipOf(voice, withWords({ durationInFrames: 240 }))]);
  await project.edit('clean_script', { removeFillers: false, maxPauseSeconds: 0.5 });
  const { clips } = await project.edit('clean_script', { removeFillers: false, removeWords: [{ itemId: 'voice', from: 1, to: 4 }] });
  assert.deepEqual(clips[0].pauses, []);
  assert.deepEqual(clips[0].removedWords.map(({ text }: { text: string }) => text), ['press the red']);
  const { clips: [longer], moved } = await project.edit('clean_script', { only: 'silence', silence: 'restore:1000' });
  assert.deepEqual(longer.pauses.map(({ wasMs, nowMs }: { wasMs: number; nowMs: number }) => [wasMs, nowMs]), [[500, 1000], [500, 967]]);
  assert(longer.removedFrames < 0);
  assert.deepEqual(moved, []);
}

// A trimmed sound does not get back what the trim took, and one without words that stay goes away.
{
  const project = await narrated([voice], [
    // Its words last from 10 to 250. It plays 60 to 200 of the recording, so from the second "press" to "now".
    clipOf(voice, withWords({ id: 'part', srcInFrame: 50, durationInFrames: 140 })),
    clipOf(voice, withWords({ id: 'gone', startFrame: 200, srcInFrame: 0, durationInFrames: 10 })),
    clipOf(voice, { id: 'next', startFrame: 220, durationInFrames: 10 }),
  ]);
  const { clips, moved } = await project.edit('clean_script', { removeWords: [{ itemId: 'part', from: 7, to: 8 }], track: 'A1' });
  assert.deepEqual(clips.map(({ removedWords, pieces }: Record<string, unknown>) => [(removedWords as Array<{ text: string }>).map(({ text }) => text), (pieces as unknown[]).length]), [[['button'], ], [['Um'], ]].map(([text], index) => [text, index ? 0 : 1]));
  assert.equal(await project.captions(), 'press@0 the@10 red@20 now@35');
  assert.deepEqual((await project.items()).map(({ id, startFrame }) => [id, startFrame]), [['part', 0], ['next', 125]]);
  assert.deepEqual(moved, [{ itemId: 'next', startFrame: 125 }]);
}

// What cannot be cut in step is refused whole, before anything changes.
{
  const project = await narrated([film, voice], [
    clipOf(film, withWords({ durationInFrames: 100 })),
    clipOf(film, withWords({ id: 'zoomed', startFrame: 100, durationInFrames: 100, zoom: { keyframes: [] } as unknown as TimelineItem['zoom'] })),
    clipOf(film, withWords({ id: 'pair', startFrame: 200, durationInFrames: 100 })),
    clipOf(film, { id: 'sound', kind: 'audio', track: 'track_a1', startFrame: 210, srcInFrame: 10, durationInFrames: 50 }),
    // The same recording at another time, as a picture in the picture, is no reason.
    clipOf(film, { id: 'inset', track: 'track_v2', startFrame: 10, srcInFrame: 100, durationInFrames: 50 }),
    clipOf(film, withWords({ id: 'linked', startFrame: 300, durationInFrames: 100 })),
    clipOf(voice, { id: 'partner', startFrame: 700 }),
    clipOf(voice, { id: 'silent', startFrame: 1100 }),
  ], { linkGroups: [{ id: 'link', itemIds: ['linked', 'partner'], anchorItemId: 'linked', mode: 'linked' }] });
  await project.rejected('clean_script', { itemId: 'zoomed' }, /animated zoom/);
  await project.rejected('clean_script', { itemId: 'pair' }, /"film\.mp4" \(pair\) belongs together with "film\.mp4" \(sound\)/);
  await project.rejected('clean_script', { itemId: 'linked' }, /\(linked\) belongs together with "voice\.wav" \(partner\)/);
  await project.rejected('clean_script', { itemId: 'silent' }, /no words yet\. Give it some with transcribe_track/);
  await project.rejected('clean_script', { removeWords: [{ itemId: 'film', from: 3, to: 12 }] }, /3 to 12 is no range of words in clip film, which has words 0 to 10/);
  await project.rejected('clean_script', { itemId: 'film', removeWords: [{ itemId: 'pair', from: 3, to: 4 }] }, /names clip pair, which is not among/);
  await project.rejected('clean_script', { itemId: 'film', only: 'noise' }, /only must be/);
  await refused(project.edit('clean_script', { removeWord: [] }), 'invalid_request', /removeWord/);
  await refused(project.inspect('clean_script', { itemId: 'film' }), 'invalid_request', /dryRun true only/);
  const { clips, moved, warning } = await project.edit('clean_script', { itemId: 'film' });
  assert.equal(clips[0].removedFrames, 15);
  assert.equal(warning, '"film.mp4" (pair) moved by -15 frames and is out of step with "film.mp4" (sound), which moved by 0. '
    + '"film.mp4" (linked) moved by -15 frames and is out of step with "voice.wav" (partner), which moved by 0.');
  assert.deepEqual(moved.map(({ itemId }: { itemId: string }) => itemId), ['zoomed', 'pair', 'linked']);
  // The word is in the video, but not in what this clip plays of it.
  const { clips: [none], changed } = await project.edit('clean_script', { removeWords: [{ itemId: clips[0].pieces[1].itemId, from: 9, to: 10 }] });
  assert.deepEqual([changed, none.removedFrames, none.alreadyGone[0].text], [false, 0, 'done']);
}

// A cut that moves a clip away from its sound must not make it look like a clip without one.
{
  const project = await narrated([film], [
    clipOf(film, withWords({ durationInFrames: 100 })),
    clipOf(film, withWords({ id: 'pair', startFrame: 100, durationInFrames: 200 })),
    clipOf(film, { id: 'sound', kind: 'audio', track: 'track_a1', startFrame: 100, durationInFrames: 200 }),
  ]);
  await project.rejected('clean_script', { track: 'V1' }, /\(pair\) belongs together with "film\.mp4" \(sound\)/);
}

// A clip begins and ends as before, also if the piece with its fade or transition is what goes.
{
  const transition = (id: string, outgoingItemId: string, incomingItemId: string) => (
    { id, type: 'cross-dissolve' as const, trackId: 'track_v1', outgoingItemId, incomingItemId, durationInFrames: 10 }
  );
  const project = await narrated([film], [
    clipOf(film, { id: 'intro', durationInFrames: 50 }),
    // From just before "Um" to the end of "done".
    clipOf(film, withWords({ startFrame: 50, srcInFrame: 8, durationInFrames: 242, fadeInFrames: 12, fadeOutFrames: 14 })),
    clipOf(film, { id: 'outro', startFrame: 292, durationInFrames: 50 }),
  ], { transitions: [transition('in', 'intro', 'film'), transition('out', 'film', 'outro')] });
  const { clips: [{ pieces }] } = await project.edit('clean_script', { removeWords: [{ itemId: 'film', from: 10, to: 11 }] });
  const clips = await project.items();
  assert.equal(heard(clips.slice(1, -1)), '25-200');
  assert.deepEqual([clips[1]!.fadeInFrames, clips[1]!.fadeOutFrames, clips.length], [12, 14, 3]);
  assert.deepEqual((await project.timeline()).transitions!.map(({ id, outgoingItemId, incomingItemId }) => [id, outgoingItemId, incomingItemId]), [
    ['in', 'intro', pieces[0].itemId], ['out', pieces[0].itemId, 'outro'],
  ]);
}

// A few frames without words before or after a cut would only flash up, so they go with it. More of them stay.
{
  const words = spoken('Um 5-20, one 30-50, two 50-70, um 80-94');
  const asset = recording(words, 'video');
  const project = await narrated([asset], [clipOf(asset, withWords({ transcript: words, durationInFrames: 100 }))]);
  await project.edit('clean_script', { track: 'V1' });
  assert.equal(heard(await project.items()), '30-70 94-100');
}

// At speed 1.1, frame 170 of the clip shows frame 187.00000000000003 of the source, which is after the start of "stays".
{
  const words = spoken('one 0-20, um 160-187, stays 187-200');
  const asset = recording(words, 'video');
  const project = await narrated([asset], [clipOf(asset, withWords({ transcript: words, durationInFrames: 181, playbackRate: 1.1 }))]);
  await project.edit('clean_script', { track: 'V1' });
  assert.match(await project.captions(), /^one@0 stays@\d+$/);
}

// A word too short for a cut stays, and the answer says so.
{
  const words = spoken('one 0-20, uh 20-21, two 21-40');
  const short = recording(words, 'video');
  const project = await narrated([short], [clipOf(short, withWords({ transcript: words }))]);
  const { clips: [clip], changed } = await project.edit('clean_script', { track: 'V1' });
  assert.deepEqual([changed, clip.notCut[0].text, clip.removedWords, clip.removedFrames], [false, 'uh', [], 0]);
}

// A last word that begins and ends in one frame goes with that frame.
{
  const words = spoken('one 0-20, uh 40-40');
  const asset = recording(words, 'video');
  const project = await narrated([asset], [clipOf(asset, withWords({ transcript: words }))]);
  await project.edit('clean_script', { track: 'V1' });
  assert.equal(heard(await project.items()), '0-20 41-300');
}

// Lines of a second language keep their times, so after a cut they are wrong.
{
  const project = await narrated([voice], [clipOf(voice, withWords({ durationInFrames: 240 }))]);
  await project.edit('edit_captions', { action: 'enable' });
  const { secondLanguage } = await project.inspect('read_captions');
  await project.edit('edit_captions', { action: 'bilingual', json: JSON.stringify({ languageCode: 'es', lines: secondLanguage.lines }) });
  assert.match((await project.edit('clean_script')).warning, /action=bilingual/);
  assert.equal((await project.edit('clean_script', { removeWords: [{ itemId: 'voice', from: 1, to: 2 }] })).warning, undefined, 'it was wrong already');
}

// Whatever is cut: removed words are never heard, the others are heard once, in order, whole and
// where the captions say.
let seed = 7;
const random = (below: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor((seed / 2147483648) * below);
};
for (let round = 0; round < 60; round += 1) {
  const kind = round % 2 ? 'video' : 'audio';
  let at = random(10);
  const words: TranscriptWord[] = Array.from({ length: 12 }, (_, index) => {
    const start = at + (random(3) ? random(4) : random(60));
    at = start + 5 + random(15);
    return { text: random(5) ? `word${index}` : 'um', start: (start / FPS) * 1000, end: (at / FPS) * 1000 };
  });
  const asset = recording(words, kind);
  const rate = kind === 'video' ? [1, 1, 1.5, 2, 0.75, 1.1][random(6)]! : 1;
  const srcInFrame = random(2) ? random(40) : 0;
  const project = await narrated([{ ...asset, durationInFrames: 1000 }], [
    clipOf(asset, { srcInFrame, playbackRate: rate, durationInFrames: Math.floor((at + 20 - srcInFrame) / rate) }),
    clipOf(asset, { id: 'next', startFrame: 5000 }),
  ]);
  await project.edit('transcribe_track', { itemIds: [asset.id] });
  const [before] = await project.items();
  const from = random(before!.transcript!.length - 2);
  const to = Math.min(before!.transcript!.length, from + 1 + random(3));
  const { clips: [clip], moved } = await project.edit('clean_script', {
    removeWords: [{ itemId: asset.id, from, to }],
    ...(random(2) ? { only: 'fillers,silence', silence: 'compress:300' } : {}), ...(random(2) ? { cutPadMs: 150 } : {}),
  });
  const pieces = (await project.items()).filter(({ id }) => id !== 'next');
  const frames = pieces.flatMap(heardFrames);
  const label = `round ${round} at speed ${rate}`;
  for (const [index, [, source]] of frames.entries()) assert(!index || source > frames[index - 1]![1], `${label}: something is heard twice`);
  const numbers = (list: Array<{ from: number; to: number }> = []) => list.flatMap((range) => Array.from({ length: range.to - range.from }, (_, index) => range.from + index));
  const notCut = numbers(clip.notCut);
  const removed = new Set(numbers(clip.removedWords));
  const visible = heardFrames(before!);
  const captions = [];
  for (const [index, word] of before!.transcript!.entries()) {
    const [start, end] = [msToFrame(word.start, FPS), msToFrame(word.end, FPS)];
    // Speeds like 1.1 leave rounding errors.
    const inWord = ([, source]: readonly [number, number]) => source > start - 1e-6 && source < end - 1e-6;
    const [wasHeard, isHeard] = [visible.filter(inWord).length, frames.filter(inWord).length];
    // At another speed, a frame of the timeline does not begin where a word does.
    const allowance = rate === 1 ? 0 : 1;
    if (notCut.includes(index)) assert(kind === 'video' && wasHeard <= 1 + 2 * allowance, `${label}: "${word.text}" ${index} is long enough to cut`);
    if (removed.has(index)) assert(isHeard <= allowance, `${label}: "${word.text}" ${index} is still heard`);
    else assert(isHeard >= wasHeard - allowance, `${label}: "${word.text}" ${index} has ${isHeard} frames instead of ${wasHeard}`);
    if (!removed.has(index) && isHeard) captions.push(word.text);
  }
  assert.equal((await project.captions()).replaceAll(/@\d+/g, ''), captions.join(' '), label);
  const total = pieces.reduce((sum, { durationInFrames }) => sum + durationInFrames, 0);
  assert.equal(before!.durationInFrames - total, clip.removedFrames);
  if (clip.removedFrames) assert.deepEqual(moved, [{ itemId: 'next', startFrame: 5000 - clip.removedFrames }]);
}
console.log('headless clean-script.verify: ok');
