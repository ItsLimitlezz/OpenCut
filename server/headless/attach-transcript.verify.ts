import { clipOf, heardFrames, narrated, recording, spoken } from './test-narration.ts';
import { refused } from './test-library.ts';
import assert from 'node:assert/strict';

const WORDS = spoken('One 20-30, two 40-50, three 60-90, four 100-110, five 110-120, six 200-210');
const film = recording(WORDS, 'video');
const voice = recording(WORDS, 'audio');

/** Every word is heard at the frames at which it was heard before, except what a cut took of it. */
function assertNothingMoved(before: ReadonlyMap<number, number>, clips: Parameters<typeof heardFrames>[0][]) {
  for (const clip of clips) for (const [frame, source] of heardFrames(clip)) assert.equal(source, before.get(frame), `frame ${frame} of ${clip.id}`);
}

// A whole sound, one trimmed in the middle of two words, and one split in the middle of a word.
{
  const volume = { volume: [{ frame: 0, value: 1 }, { frame: 40, value: 0 }] };
  const project = await narrated([voice], [
    clipOf(voice, { id: 'whole', keyframes: volume, fadeInFrames: 30, fadeOutFrames: 100 }),
    clipOf(voice, { id: 'trimmed', startFrame: 400, srcInFrame: 45, durationInFrames: 60 }),
    clipOf(voice, { id: 'left', startFrame: 500, durationInFrames: 70 }),
    clipOf(voice, { id: 'right', startFrame: 570, srcInFrame: 70, durationInFrames: 230 }),
    clipOf(voice, { id: 'silent', startFrame: 900, srcInFrame: 220, durationInFrames: 50 }),
  ]);
  const before = new Map((await project.items()).flatMap(heardFrames));
  const { attached, skipped, changed } = await project.edit('transcribe_track');
  assert.equal(changed, true);
  const name = 'voice.wav';
  assert.deepEqual(attached, [
    { itemId: 'whole', name, words: 6, startFrame: 20, durationInFrames: 190, was: { startFrame: 0, durationInFrames: 300 } },
    // Half of "two" is in it, and less than that of "four".
    { itemId: 'trimmed', name, words: 2, startFrame: 400, durationInFrames: 45, was: { startFrame: 400, durationInFrames: 60 } },
    { itemId: 'left', name, words: 2, startFrame: 520, durationInFrames: 30, was: { startFrame: 500, durationInFrames: 70 } },
    { itemId: 'right', name, words: 4, startFrame: 570, durationInFrames: 140, was: { startFrame: 570, durationInFrames: 230 } },
  ]);
  assert.deepEqual(skipped, [{ itemId: 'silent', reason: 'no-speech' }]);
  const clips = await project.items();
  assertNothingMoved(before, clips);
  assert.equal(await project.captions(), 'One@20 two@40 three@60 four@100 five@110 six@200 two@400 three@415 One@520 two@540 three@570 four@600 five@610 six@700');
  const [whole] = clips;
  assert.deepEqual(whole!.keyframes!.volume!.map(({ frame, value }) => [frame, value]), [[0, 0.5], [20, 0]], 'the volume changes when it did before');
  assert.deepEqual([whole!.fadeInFrames, whole!.fadeOutFrames], [10, 10], 'a fade ends and begins where it did');
  assert.deepEqual([whole!.transcriptGenerationId, whole!.transcript![3]!.id], ['generation-voice', 'w3']);

  // Again it does nothing, also after the words were edited.
  await project.edit('clean_script', { removeWords: [{ itemId: 'whole', from: 1, to: 2 }] });
  const { revision } = await project.stored();
  const again = await project.edit('transcribe_track');
  assert.deepEqual([again.changed, again.attached, again.skipped.length], [false, [], 5]);
  assert.deepEqual(again.skipped[0], { itemId: 'whole', reason: 'already-transcribed' });
  assert.equal((await project.stored()).revision, revision);
}

// A video keeps its length and place. Which words are heard follows from what it plays.
{
  const project = await narrated([film], [
    clipOf(film, { id: 'fast', srcInFrame: 40, durationInFrames: 40, playbackRate: 2 }),
    clipOf(film, { id: 'other', startFrame: 100 }),
  ]);
  const before = await project.items();
  const { attached } = await project.edit('transcribe_track', { itemIds: ['fast'] });
  assert.deepEqual(attached, [{ itemId: 'fast', name: 'film.mp4', words: 4, startFrame: 0, durationInFrames: 40 }]);
  const [fast, other] = await project.items();
  assert.deepEqual([fast!.srcInFrame, fast!.transcript!.length], [40, 6]);
  assert.deepEqual(other, before[1]);
  assert.equal(await project.captions(), 'two@0 three@10 four@30 five@35');
}

// Without a transcript of the media, all of it is refused, and the message says what to run.
{
  const fresh = recording(undefined, 'audio', 'fresh');
  const stale = { ...recording(WORDS, 'audio', 'stale'), transcriptStale: true };
  const project = await narrated([voice, fresh, stale], [
    clipOf(voice, {}),
    clipOf(fresh, { startFrame: 300 }),
    clipOf(stale, { startFrame: 600 }),
    clipOf(voice, { id: 'quick', startFrame: 0, track: 'track_a2', playbackRate: 1.5, durationInFrames: 200 }),
    clipOf(voice, { id: 'old', startFrame: 300, track: 'track_a2', transcript: WORDS, transcriptGenerationId: 'earlier' }),
  ]);
  await project.rejected('transcribe_track', {}, /^No transcript yet for "fresh\.wav" \(asset fresh\), "stale\.wav" \(asset stale\)\. Run start_transcription for it, wait/);
  await project.rejected('transcribe_track', { track: 'A2' }, /"voice\.wav" \(quick\) plays at speed 1\.5\. .*speed to 1/);
  await project.rejected('transcribe_track', { track: 'A7' }, /no track "A7"/);
  await project.rejected('transcribe_track', { track: 'V1' }, /no audio or video clip on V1/);
  await project.rejected('transcribe_track', { itemIds: ['gone'] }, /^no item gone$/);
  await refused(project.edit('transcribe_track', { provider: 'openai' }), 'invalid_request', /provider/);
  const { skipped } = await project.edit('transcribe_track', { itemIds: ['old', 'voice'] });
  assert.match(skipped[0].note, /earlier transcription/);
  await project.edit('edit_track', { action: 'update', trackId: 'A2', json: '{"locked":true}' });
  await project.rejected('transcribe_track', { itemIds: ['quick'] }, /A2 is locked/);
}
console.log('headless attach-transcript.verify: ok');
