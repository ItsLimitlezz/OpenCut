// Runnable verify for deterministic timeline.md round trips:
// `npx tsx src/script/script.check.ts`.
import assert from 'node:assert';
import type { TimelineItem, TimelineState, ProjectDoc, Timeline } from '../editor/types';
import { makeDraft } from '../editor/store';
import { serializeTimeline } from './serialize';
import { applyScript } from './apply';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';

// speech: two sentences → two [sN] segments (words at 500ms each)
const W = (texts: string[], t0 = 0) =>
  texts.map((text, i) => ({ text, start: t0 + i * 500, end: t0 + i * 500 + 400 }));
const speechWords = [...W(['Hello', 'brave', 'new', 'world.']), ...W(['Keep', 'this', 'sentence.'], 2000)];

const speech: TimelineItem = {
  id: 'it_speech', track: 'A1', startFrame: 0, durationInFrames: 101,
  name: 'voice.mp3', kind: 'audio', src: '/a.mp3', transcript: speechWords, deletedWordIdx: [],
};
const clipA: TimelineItem = { id: 'it_a', track: 'V1', startFrame: 0, durationInFrames: 44, name: 'a.mp4', kind: 'video', src: '/a.mp4' };
const clipB: TimelineItem = { id: 'it_b', track: 'V1', startFrame: 74, durationInFrames: 46, name: 'b.mp4', kind: 'video', src: '/b.mp4' };

const state: TimelineState = { fps: 30, width: 1920, height: 1080, items: [clipA, clipB, speech], selectedId: null };
const doc = (s: TimelineState): ProjectDoc => {
  const tl: Timeline = { ...s, id: 'tl1', name: 'T', order: 0 };
  return { version: CURRENT_PROJECT_VERSION, assets: [], mediaFolders: [], timelines: [tl], activeTimelineId: 'tl1' };
};

// ── 1. serialization shape + round-trip stability ──
const { md, stamp } = serializeTimeline(state);
assert.ok(md.includes('## V1') && md.includes('## A1'), 'track sections');
assert.ok(md.includes('### voice.mp3') && md.includes('[s1] Hello brave new world.'), 'seg row');
assert.ok(md.includes('[s2] Keep this sentence.'), 'second segment');
assert.ok(md.includes('[c1] 44f') && md.includes('[gap 30f]') && md.includes('[c1] 46f'), 'clip + gap rows');
assert.ok(md.includes(`script-stamp:${stamp}`), 'stamp comment');

// no-op apply: valid script, zero changes
{
  const d = makeDraft(doc(state));
  const r = applyScript(d.getState, d.commands, md);
  assert.deepStrictEqual([r.removed.length, r.changes.length], [0, 0], 'no-op apply changes nothing');
  assert.strictEqual(d.takeActions().length, 0, 'no actions recorded');
}

// ── 2. word strike → deletion (删词=删视频) ──
{
  const d = makeDraft(doc(state));
  const edited = md.replace('[s1] Hello brave new world.', '[s1] Hello ~~brave new~~ world.');
  applyScript(d.getState, d.commands, edited);
  const it = d.getState().items.find((x) => x.id === 'it_speech')!;
  assert.deepStrictEqual([...(it.deletedWordIdx ?? [])].sort(), [1, 2], 'brave+new deleted');
  assert.ok(it.durationInFrames < 101, 'duration re-derived shorter');
}

// ── 3. whole-row strike → whole segment deleted ──
{
  const d = makeDraft(doc(state));
  const edited = md.replace('[s2] Keep this sentence.', '~~[s2] Keep this sentence.~~');
  applyScript(d.getState, d.commands, edited);
  const it = d.getState().items.find((x) => x.id === 'it_speech')!;
  assert.deepStrictEqual([...(it.deletedWordIdx ?? [])].sort(), [4, 5, 6], 'segment 2 words deleted');
}

// ── 4. restore: re-adding previously deleted words ──
{
  const withDeleted: TimelineState = {
    ...state,
    items: state.items.map((it) => (it.id === 'it_speech' ? { ...it, deletedWordIdx: [1, 2], durationInFrames: 70 } : it)),
  };
  const cur = serializeTimeline(withDeleted);
  assert.ok(cur.md.includes('[s1] Hello world.'), 'deleted words absent from serialization');
  const d = makeDraft(doc(withDeleted));
  const edited = cur.md.replace('[s1] Hello world.', '[s1] Hello brave new world.');
  const r = applyScript(d.getState, d.commands, edited);
  const it = d.getState().items.find((x) => x.id === 'it_speech')!;
  assert.deepStrictEqual(it.deletedWordIdx ?? [], [], 'words restored');
  assert.ok(r.changes.some((c) => c === 'voice.mp3: restored 2 word(s)'), 'restore audited');
}

// ── 5. clip row deletion + gap close + repack ──
{
  const d = makeDraft(doc(state));
  const edited = md.replace('[c1] 44f\n', '').replace('[gap 30f]\n', '');
  const r = applyScript(d.getState, d.commands, edited);
  const s = d.getState();
  assert.ok(!s.items.some((x) => x.id === 'it_a'), 'clip a removed');
  assert.strictEqual(s.items.find((x) => x.id === 'it_b')!.startFrame, 0, 'b repacked to 0');
  assert.ok(r.removed.length >= 1, 'removal audited');
}

// ── 6. reorder clips by moving lines (frames re-derived) ──
{
  const s2: TimelineState = { ...state, items: [clipA, { ...clipB, startFrame: 44 }, speech] };
  const base2 = serializeTimeline(s2);
  const d = makeDraft(doc(s2));
  const edited = base2.md
    .replace('### a.mp4\n[c1] 44f\n### b.mp4\n[c1] 46f', '### b.mp4\n[c1] 46f\n### a.mp4\n[c1] 44f');
  applyScript(d.getState, d.commands, edited);
  const s = d.getState();
  assert.strictEqual(s.items.find((x) => x.id === 'it_b')!.startFrame, 0, 'b now first');
  assert.strictEqual(s.items.find((x) => x.id === 'it_a')!.startFrame, 46, 'a follows b');
}

// ── 7. guards: stale stamp / rewriting words / replay ──
{
  const d = makeDraft(doc(state));
  assert.throws(() => applyScript(d.getState, d.commands, md.replace(/script-stamp:\w+/, 'script-stamp:zzz')), /stale/, 'stale stamp rejected');
  assert.throws(() => applyScript(d.getState, d.commands, md.replace('Keep this sentence.', 'Keep that sentence.')), /line \d+: "Keep that sentence." does not match the spoken words/, 'rewritten words rejected');
  assert.throws(() => applyScript(d.getState, d.commands, md.replace('[s2] Keep', '[s2] Keep this sentence.\n[s2] Keep')), /appears twice/, 'replay rejected');
  assert.strictEqual(d.takeActions().length, 0, 'failed applies dispatch nothing (atomic)');
}

// ── 8. tolerant matching: case/punctuation don't count as word changes ──
{
  const d = makeDraft(doc(state));
  const edited = md.replace('[s1] Hello brave new world.', '[s1] hello BRAVE ~~new~~ world');
  applyScript(d.getState, d.commands, edited);
  const it = d.getState().items.find((x) => x.id === 'it_speech')!;
  assert.deepStrictEqual([...(it.deletedWordIdx ?? [])], [2], 'only ~~new~~ deleted despite case/punct drift');
}

// ── 9. an unclosed comment with a long run of spaces is refused at once (this once took minutes) ──
{
  const d = makeDraft(doc(state));
  const started = performance.now();
  assert.throws(() => applyScript(d.getState, d.commands, `<!--${' '.repeat(50_000)}x`), /line 1: cannot read "<!--/);
  assert.ok(performance.now() - started < 1000, 'refused within a second');
}

// ── 10. the text may leave deleted words out, as read_script does ──
const spoken = (texts: string[], deletedWordIdx: number[] = []): TimelineState => ({
  ...state,
  items: [{ ...speech, transcript: W(texts), deletedWordIdx, durationInFrames: 1 }],
});
/** What a script edit does to the deleted words of the clip. `edit` changes the text of the first sentence. */
const edited = (before: TimelineState, edit: (text: string) => string) => {
  const d = makeDraft(doc(before));
  const { md: script } = serializeTimeline(d.getState());
  const { changes } = applyScript(d.getState, d.commands, script.replace(/(?<=^\[s1\] ).*/m, edit));
  return { deleted: [...(d.getState().items[0]?.deletedWordIdx ?? [])].sort((a, b) => a - b), changes: changes.filter((change) => !change.includes('moved')) };
};
for (const [texts, deleted, shown, text, after] of [
  [['We', 'built', 'something', 'small', 'today.'], [2], 'We built small today.', 'We ~~built~~ small today.', [1, 2]],
  [['We', 'built', 'something', 'small', 'today.'], [2, 3], 'We built today.', 'We built something today.', [3]],
  [['We', 'built', 'something', 'small', 'today.'], [2], 'We built small today.', 'We built ~~something~~ small', [2, 4]],
  [['No,', 'no,', 'no,', 'yes.'], [0], 'no, no, yes.', '~~no,~~ no, yes.', [0, 1]],
  [['No,', 'no,', 'no,', 'yes.'], [1], 'No, no, yes.', 'No, ~~no,~~ yes.', [1, 2]],
  [['今天', '天', '天气', '很', '好。'], [1], '今天天气很好。', '今天天气~~很~~好。', [1, 3]],
  // Punctuation alone, which case 8 allows to change, goes only with text that is struck or cut off.
  [['Well', '—', 'yes', '…'], [], 'Well — yes …', 'well, YES', []],
  [['Well', '—', 'yes', '…'], [1], 'Well yes …', '~~Well~~ yes …', [0, 1]],
  [['Well', '—', 'yes', '…'], [], 'Well — yes …', '~~Well —~~ yes ~~…~~', [0, 1, 3]],
  [['Well', '—', 'yes', '…'], [], 'Well — yes …', 'Well —', [2, 3]],
  // Written back, a mark is restored. The mark of a word beside it does not count.
  [['Well', '—', 'yes.'], [1], 'Well yes.', 'Well — yes.', []],
  [['Well', '—', 'yes.'], [1], 'Well yes.', '~~Well~~ — ~~yes.~~', [0, 2]],
  [['Well—', '—', 'yes.'], [1], 'Well— yes.', 'Well— — yes.', []],
  [['Well', '—', 'yes', '—', 'no.'], [1, 2, 3], 'Well no.', 'Well — no.', [2, 3]],
  [['Well—', '—', 'yes.'], [1], 'Well— yes.', 'Well— ~~yes.~~', [1, 2]],
] as Array<[string[], number[], string, string, number[]]>) {
  const before = spoken(texts, deleted);
  assert.deepStrictEqual(edited(before, (row) => { assert.strictEqual(row, shown); return row; }), { deleted, changes: [] }, shown);
  assert.deepStrictEqual(edited(before, () => text).deleted, after, text);
}

// ── 11. whatever was deleted before: the unchanged text changes nothing, and an edited text is what is left ──
{
  let seed = 1;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  for (let round = 0; round < 3000; round++) {
    const words = Array.from({ length: 1 + random(9) }, () => ['no,', 'No', 'nono', 'on', 'yes', '—', '好', '你好', '-', 'no—', '—on'][random(11)]!);
    const deleted = words.map((_, index) => index).filter(() => random(3) === 0);
    if (deleted.length === words.length) continue;
    const before = spoken(words, deleted);
    assert.deepStrictEqual(edited(before, (row) => row), { deleted, changes: [] }, words.join(' '));

    // Strike some of the words that are shown, and write some of the deleted ones back.
    const wanted = words.map((text, index) => ({ text, shown: !deleted.includes(index) || random(3) === 0, struck: random(3) === 0 })).filter(({ shown }) => shown);
    if (!wanted.some(({ text, struck }) => letters(text) && !struck)) continue;
    const after = edited(before, () => wanted.map(({ text, struck }) => (struck ? `~~${text}~~` : text)).join(' ')).deleted;
    const left = words.filter((_, index) => !after.includes(index));
    assert.strictEqual(letters(left.join('')), letters(wanted.filter(({ struck }) => !struck).map(({ text }) => text).join('')), words.join(' '));
  }
}

// ── 12. a long recording without a full stop, with the same words all over, takes no time ──
{
  const texts = Array.from({ length: 12_000 }, (_, index) => ['la', 'la,', 'oh'][index % 3]!);
  const deleted = texts.map((_, index) => index).filter((index) => index % 5 === 0);
  const started = performance.now();
  assert.deepStrictEqual(edited(spoken(texts, deleted), (row) => row), { deleted, changes: [] });
  const last = texts.length - 1;
  assert.deepStrictEqual(edited(spoken(texts, deleted), (row) => row.replace(/oh$/, '~~oh~~')).deleted, [...deleted, last]);
  assert.throws(() => edited(spoken(texts, deleted), (row) => `${row} na`), /does not match the spoken words/);
  const same = spoken(texts.map(() => 'la'), deleted);
  assert.deepStrictEqual(edited(same, (row) => row.replace(/la$/, 'la la')).deleted.length, deleted.length - 1);
  assert.throws(() => edited(same, (row) => `${row} na`), /does not match the spoken words/);
  assert.ok(performance.now() - started < 10_000, 'done within ten seconds');
}

/** A timeline of its own, and what a script edit of it leaves. `edit` changes the text of read_script. */
const speechClip = (id: string, startFrame: number, transcript = W(['We', 'built', 'it', 'today.'])): TimelineItem => (
  { ...speech, id, name: `${id}.mp3`, startFrame, durationInFrames: Math.round(transcript.at(-1)!.end * 0.03), transcript }
);
const timelineOf = (items: TimelineItem[], more: Partial<TimelineState> = {}) => {
  const d = makeDraft(doc({ ...state, items, ...more }));
  return {
    edit: (edit: (text: string) => string, showSilence = false) => (
      applyScript(d.getState, d.commands, edit(serializeTimeline(d.getState(), { showSilence }).md))
    ),
    clip: (id: string) => d.getState().items.find((item) => item.id === id),
    places: () => Object.fromEntries(d.getState().items.map(({ id, startFrame, durationInFrames }) => [id, [startFrame, durationInFrames]])),
  };
};

// ── 13. a speech clip that gets longer pushes every clip that is in the way ──
{
  const { edit, clip, places } = timelineOf([speechClip('one', 0), speechClip('two', 57), speechClip('three', 114)]);
  const whole = places();
  edit((text) => text.replace('We built it today.', 'We ~~built it~~ today.'));
  const { one: [, short] } = places() as Record<string, [number, number]>;
  assert.ok(short < 57);
  assert.deepStrictEqual(places(), { one: [0, short], two: [short, 57], three: [short + 57, 57] });
  edit((text) => text.replace('We today.', 'We built it today.'));
  assert.deepStrictEqual([clip('one')!.deletedWordIdx, places()], [[], whole]);
}

// ── 14. an edit of a locked track is refused, whatever it does. Other tracks can still be edited ──
{
  const paused = [...W(['We', 'built', 'it', 'today.']), ...W(['It', 'works.'], 4000)];
  const group = { id: 'pair', itemIds: ['it_a', 'talk'], anchorItemId: 'it_a', mode: 'linked' as const };
  const { edit, clip, places } = timelineOf([clipA, clipB, speechClip('talk', 30, paused)], {
    trackOrder: ['V1', 'A1'],
    tracks: { V1: { kind: 'video' }, A1: { kind: 'audio', locked: true } },
    linkGroups: [group],
  });
  const before = places();
  const pause = /\[silence=(\S+)s\]/;
  for (const [change, showSilence] of [
    [(text) => text.replace('built', '~~built~~')],
    [(text) => text.replace(/\[s\d\].*\n/g, '')],
    [(text) => text.replace('[gap 30f]\n### talk.mp3', '### talk.mp3')],
    [(text) => text.replace(pause, '[silence=$1s→0.2s]'), true],
    [(text) => text.replace(pause, '~~[silence=$1s]~~'), true],
    [(text) => text.replace('[c1] 44f\n', '')], // It is linked with the clip on the locked track.
  ] as Array<[(text: string) => string, boolean?]>) {
    assert.throws(() => edit((text) => { assert.notStrictEqual(change(text), text); return change(text); }, showSilence), /^Error: Track A1 is locked\./, String(change));
    assert.deepStrictEqual([places(), clip('talk')!.deletedWordIdx, clip('talk')!.gapCapsMs], [before, [], undefined]);
  }
  assert.deepStrictEqual(edit((text) => text, true), { ok: true, removed: [], changes: [] });
  edit((text) => text.replace('[c1] 44f\n[gap 30f]\n', '[c1] 44f\n'));
  assert.deepStrictEqual(places(), { ...before, it_b: [44, 46] });
}

// ── 15. pauses can be edited in a clip that starts later, where the gap has a section of its own ──
{
  const paused = [...W(['We', 'built', 'it', 'today.']), ...W(['It', 'works.'], 4000)];
  const { edit, clip, places } = timelineOf([speechClip('talk', 30, paused)]);
  assert.deepStrictEqual(edit((text) => text, true).changes, []);
  assert.throws(() => edit((text) => text.replace(/\[silence=.*\n/, ''), true), /"talk\.mp3": the number of silence markers changed/);
  const { talk: [, long] } = places() as Record<string, [number, number]>;
  assert.deepStrictEqual(edit((text) => text.replace(/\[silence=(\S+)s\]/, '[silence=$1s→0.2s]'), true).changes, ['talk.mp3: changed a pause']);
  assert.deepStrictEqual(Object.values(clip('talk')!.gapCapsMs!), [200]);
  assert.ok(places().talk![1]! < long);
  assert.deepStrictEqual(edit((text) => text.replace(/\[(?:s\d|silence).*\n/g, ''), true).removed, ['talk.mp3 (whole speech clip)']);
}

// ── 16. the parts of a split clip have the same name, and each can be edited and moved ──
{
  const { edit, clip, places } = timelineOf([
    speechClip('first', 0), { ...speechClip('second', 57), name: 'first.mp3' }, { ...speechClip('third', 114), name: 'first.mp3' },
  ]);
  assert.deepStrictEqual(edit((text) => text).changes, []);
  edit((text) => {
    const [head, first, second, third] = text.split(/(?=^### )/m) as [string, string, string, string];
    assert.deepStrictEqual([first, second, third].map((part) => part.split('\n')[0]), ['### first.mp3', '### first.mp3 #2', '### first.mp3 #3']);
    return `${head}${third.trimEnd()}\n${first}${second.replace('built', '~~built~~')}`;
  });
  assert.deepStrictEqual(['first', 'second', 'third'].map((id) => clip(id)!.deletedWordIdx), [[], [1], []]);
  assert.deepStrictEqual([places().third, places().first, places().second![0]], [[0, 57], [57, 57], 114]);
}

// ── 17. clips are moved on a track that has an id of its own, and a move that is not possible is an error ──
{
  const own = { trackOrder: ['track_v', 'track_w'], tracks: { track_v: { kind: 'video' as const }, track_w: { kind: 'video' as const } } };
  const on = (clip: TimelineItem, track: string, startFrame: number, id = clip.id): TimelineItem => ({ ...clip, id, name: `${id}.mp4`, track, startFrame });
  const swapped = timelineOf([on(clipA, 'track_v', 0), on(clipB, 'track_v', 44)], own);
  swapped.edit((text) => text.replace(/(### it_a.*\n.*\n)(### it_b.*\n.*\n)/, '$2$1'));
  assert.deepStrictEqual(swapped.places(), { it_a: [46, 44], it_b: [0, 46] });

  const blocked = timelineOf([on(clipA, 'track_v', 60), on(clipA, 'track_w', 0, 'other'), on(clipA, 'track_w', 60, 'linked')], {
    ...own, linkGroups: [{ id: 'pair', itemIds: ['it_a', 'linked'], anchorItemId: 'it_a', mode: 'linked' }],
  });
  assert.throws(() => blocked.edit((text) => text.replace('[gap 60f]\n', '')), /"it_a\.mp4" cannot start at frame 0\./);
}

// ── 18. a clip that moves along with a linked one is where the script wants it, whichever track names it ──
{
  const { edit, places } = timelineOf([{ ...clipA, startFrame: 57 }, speechClip('talk', 0), { ...speechClip('more', 57), durationInFrames: 44 }], {
    trackOrder: ['V1', 'A1'],
    linkGroups: [{ id: 'pair', itemIds: ['it_a', 'more'], anchorItemId: 'it_a', mode: 'linked' }],
  });
  edit((text) => text.replace(/### talk\.mp3\n.*\n/, ''));
  assert.deepStrictEqual([places().it_a![0], places().more![0], places().talk], [0, 0, undefined]);
}

// ── 19. a speech clip whose words are all deleted keeps its place ──
{
  const silent = { ...speechClip('silent', 30), kind: 'video' as const, track: 'V1', deletedWordIdx: [0, 1, 2, 3] };
  const { edit, clip, places } = timelineOf([silent, { ...clipA, startFrame: 87 }, { ...clipB, startFrame: 150 }]);
  const before = places();
  assert.deepStrictEqual(edit((text) => text), { ok: true, removed: [], changes: [] });
  edit((text) => text.replace(/\[c1\] 46f\n?/, ''));
  assert.deepStrictEqual([clip('it_b'), places()], [undefined, { silent: before.silent, it_a: before.it_a }]);
  edit((text) => text.replace('[gap 30f]\n', ''));
  assert.deepStrictEqual(places(), { silent: [0, 57], it_a: [57, 44] });
}

// ── 20. the text of a track that nobody changed changes nothing there, however its clips lie and whatever they are called ──
{
  const names = ['', ' a', 'a ', 'a\nb', '~~a~~', 'a #2', 'a', '## V1'];
  const clips = names.map((name, index) => ({ ...speechClip(`c${index}`, index * 60), name }));
  const { edit, clip } = timelineOf(clips);
  assert.deepStrictEqual(edit((text) => text), { ok: true, removed: [], changes: [] });
  edit((text) => text.replaceAll('built', '~~built~~'));
  assert.deepStrictEqual(clips.map(({ id }) => clip(id)!.deletedWordIdx), names.map(() => [1]));

  const old = timelineOf([{ ...clipA, startFrame: 0 }, { ...clipB, startFrame: 20 }, speechClip('talk', 0)], {
    trackOrder: ['V1', 'A1'], tracks: { V1: { kind: 'video', locked: true }, A1: { kind: 'audio' } },
  });
  old.edit((text) => text.replace('built', '~~built~~'));
  assert.deepStrictEqual([old.clip('talk')!.deletedWordIdx, old.places().it_b![0]], [[1], 20]);
}

console.log('script.check OK');
