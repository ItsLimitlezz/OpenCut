// Motion graphics, editing projects and drafts for JianYing and CapCut, made by real workers: what is in the
// files, that they carry nothing of the server or of another project, and the check of a finished video.
import { contextFor, createTestProject, MEDIA_ROOT, principal, refused, TEST_ROOT, writeWav } from '../test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { MediaAsset, ProjectDoc, TimelineItem } from '../../../src/editor/types.ts';
import { ffmpegBin, ffprobeBin } from '../../media-binaries.ts';
import { uploadDir } from '../../media-dir.ts';
import { registerMediaReference } from '../../media-references.ts';
import { getStoredEntry, setStoredEntry } from '../../plugins/project-store.ts';
import { artifactStore, openArtifact } from '../artifacts.ts';
import type { JsonObject } from '../contract.ts';
import { createDispatcher } from '../dispatch.ts';
import type { Job } from '../job-record.ts';
import { artifactOperations } from '../operations/artifacts.ts';
import { jobOperations } from '../operations/jobs.ts';
import type { ExportCheck } from './export-check.ts';
import { mediaFileOf, portableName, uniqueNames } from './export-package.ts';
import { DRAFT_FOLDER, portableDocument } from './jianying-draft.ts';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { disposeServeBundle } from '../../../remotion/serve-bundle.mjs';

// Another implementation than the one that writes them.
const AdmZip = createRequire(import.meta.url)('adm-zip') as new (path: string) => {
  getEntries(): Array<{ readonly entryName: string; getData(): Buffer }>;
};

const dispatcher = createDispatcher([...jobOperations, ...artifactOperations]);
const [editor, viewer] = [principal(['read', 'export']), principal(['read'])];
const call = (name: string, args: JsonObject, caller = editor) => dispatcher.dispatch(name, args, contextFor(caller));
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

// ── media: of the project, and of another one ───────────────────────────────

const file = (name: string) => join(uploadDir(), name);
const src = (name: string) => `/media/uploads/${name}`;
mkdirSync(uploadDir(), { recursive: true });
const ffmpeg = (...args: string[]) => execFileSync(ffmpegBin(), ['-v', 'error', ...args]);
ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file('harbour.mp4'));
ffmpeg('-f', 'lavfi', '-i', 'color=yellow:s=200x100', '-frames:v', '1', file('photo.png'));
copyFileSync(file('photo.png'), file('of-somebody-else.png'));
// This one stays where the operator has it. The project only names it.
writeWav(join(MEDIA_ROOT, 'voice.wav'), 2);
await registerMediaReference(uploadDir(), 'voice.wav', join(MEDIA_ROOT, 'voice.wav'));

const card = (color: string) => `const Card = () => <AbsoluteFill><div style={{ position: 'absolute', left: 80, top: 45, width: 160, height: 90, background: '${color}' }} /></AbsoluteFill>;`;
const at = (startFrame: number, item: Partial<TimelineItem>): TimelineItem => ({
  id: item.name!, name: 'x', kind: 'video', track: 'track_v1', startFrame, durationInFrames: 15, ...item,
});
const graphic = (name: string, startFrame: number, code: string, id = name): TimelineItem => (
  at(startFrame, { id, name, kind: 'motion-graphic', track: 'track_v2', code, props: {}, width: 320, height: 180, durationInFrames: 30 }));
const items: TimelineItem[] = [
  at(0, { id: 'first', name: 'Harbour: "dawn"', src: src('harbour.mp4'), srcInFrame: 15, originalFilePath: '/home/ana/films/harbour.mp4' }),
  at(15, { id: 'second', name: 'Harbour again', src: src('harbour.mp4') }),
  at(30, { id: 'photo', name: 'Photo', kind: 'image', src: src('photo.png') }),
  at(0, { id: 'voice', name: 'Voice', kind: 'audio', track: 'track_a1', src: src('voice.wav'), durationInFrames: 45 }),
  graphic('Title', 0, card('red'), 'red'), graphic('title', 30, card('blue'), 'blue'),
];
async function projectWith(name: string, timelineItems: TimelineItem[], assets: MediaAsset[] = []): Promise<string> {
  const { id } = await createTestProject(name, 0);
  const key = `project:${id}`;
  const doc = (await getStoredEntry(key)).value as ProjectDoc;
  const timeline = { ...doc.timelines[0]!, fps: 30, width: 320, height: 180, items: timelineItems };
  await setStoredEntry(key, { ...doc, assets, timelines: [timeline] });
  return id;
}
const pool: MediaAsset = { id: 'pool', kind: 'motion-graphic', name: 'From the pool', src: '', durationInFrames: 30, code: card('lime'), props: {}, width: 320, height: 180 };
const projectId = await projectWith('Harbour', items, [pool]);
const broken = await projectWith('Broken', [items[0]!, graphic('Good', 0, card('red')), graphic('Bad', 10, 'const Bad = () => <b')]);
const start = async (args: JsonObject, project = projectId) => (await call('start_export', { projectId: project, ...args })).job as Job;

/** What is in the archive or file of an export that ends well. */
async function finished({ id, projectId: project }: Job) {
  for (;;) {
    const job = (await call('get_job', { projectId: project, jobId: id, waitSeconds: 55 })).job as Job;
    if (job.status === 'queued' || job.status === 'running') continue;
    assert.equal(job.status, 'completed', JSON.stringify(job.error));
    const { artifact, path } = await openArtifact(project, job.artifactId!);
    return { job, artifact, path };
  }
}
async function archive(job: Job) {
  const done = await finished(job);
  assert.equal(done.artifact.mediaType, 'application/zip');
  const entries = new Map(new AdmZip(done.path).getEntries().map((entry) => [entry.entryName, entry.getData()]));
  // Whatever it is, it says nothing about this machine.
  for (const [name, data] of entries) {
    for (const secret of [TEST_ROOT, uploadDir(), process.cwd(), '/home/ana']) {
      assert(!name.includes(secret) && !data.includes(secret), `${name} names ${secret}`);
    }
  }
  return { ...done, entries };
}
const write = (name: string, data: Buffer) => { writeFileSync(join(TEST_ROOT, name), data); return join(TEST_ROOT, name); };
/** Red, green, blue and opacity at a corner and in the middle of the first picture. */
function pixels(path: string, decoder: readonly string[] = []): number[][] {
  const raw = execFileSync(ffmpegBin(), ['-v', 'error', ...decoder, '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { maxBuffer: 1 << 26 });
  const pixel = (x: number, y: number) => [...raw.subarray((y * 320 + x) * 4, (y * 320 + x) * 4 + 4)];
  return [pixel(5, 5), pixel(160, 90)];
}
const isSeeThrough = ([, , , alpha]: number[]) => alpha === 0;

// ── names and paths ─────────────────────────────────────────────────────────

{
  assert.equal(mediaFileOf(src('photo.png')), file('photo.png'));
  assert.equal(mediaFileOf(src('voice.wav')), join(MEDIA_ROOT, 'voice.wav'));
  for (const path of [file('photo.png'), `file://${file('photo.png')}`, '/etc/passwd', '/media/uploads/../../../../etc/passwd', '/media/uploads/%2e%2e/x', 'photo.png']) {
    assert.equal(mediaFileOf(path), null, path);
  }
  const unique = uniqueNames();
  assert.deepEqual(['A.mov', 'a.mov', 'A.mov'].map(unique), ['A.mov', 'a (2).mov', 'A (3).mov']);
  assert.deepEqual(['--drafts', 'Night: "one".', '...'].map((name) => portableName(name, 'x')), ['drafts', 'Night_ _one_', 'x']);

  const made = JSON.stringify({ a: '/work/d/Film/assets/video/a b.mp4', draft_root_path: '/work/d', text: 'at /work' });
  assert.deepEqual(JSON.parse(portableDocument('draft_content.json', made, '/work/d/Film', '/work/d')), {
    a: `${DRAFT_FOLDER}/assets/video/a b.mp4`, draft_root_path: '', text: 'at /work',
  });
  assert.throws(() => portableDocument('draft_content.json', '{"left":"see /work/d/other"}', '/work/d/Film', '/work/d'), /still names/);
}

// ── what is refused before anything runs ────────────────────────────────────

const soundOnly = await projectWith('Sound', [items[3]!]);
const foreign = await projectWith('Foreign', [at(0, { id: 'path', name: 'Path', kind: 'image', src: file('of-somebody-else.png') })]);
for (const [args, code, message, project] of [
  [{ itemIds: ['red'] }, 'invalid_request', /itemIds does not apply/],
  [{ format: 'audio', check: true }, 'invalid_request', /check/],
  [{ format: 'jianying', codec: 'h264' }, 'invalid_request', /codec does not apply/],
  [{ format: 'fcpxml', check: true }, 'invalid_request', /check does not apply/],
  [{ format: 'motion_graphics', codec: 'h264' }, 'invalid_request', /transparency/],
  [{ format: 'motion_graphics', itemIds: ['photo'] }, 'invalid_request', /neither/],
  [{ format: 'motion_graphics', itemIds: ['Good'] }, 'not_found', /No item/],
  [{ format: 'motion_graphics', assetId: 'photo' }, 'not_found', /No motion graphic/],
  [{ format: 'motion_graphics' }, 'export_rejected', /no motion graphics/, soundOnly],
  [{ format: 'jianying' }, 'export_rejected', /at least one video/, soundOnly],
  [{ format: 'jianying' }, 'export_rejected', undefined, foreign],
] as Array<[JsonObject, Parameters<typeof refused>[1], RegExp | undefined, string?]>) {
  await refused(start(args, project), code, message);
}
await refused(call('start_export', { projectId, format: 'jianying' }, viewer), 'forbidden');

process.env.CC_RENDER_TIMEOUT_MS = '120000';
try {
  // ── one graphic is a film, several are an archive ─────────────────────────

  const [one, webm, several] = [
    await start({ format: 'motion_graphics', assetId: 'pool' }, await projectWith('Nothing on the timeline', [], [pool])),
    await start({ format: 'motion_graphics', itemIds: ['red'], codec: 'vp8', name: 'Card' }),
    await start({ format: 'motion_graphics', name: 'Harbour' }),
  ];
  const { artifact, path } = await finished(one);
  assert.equal(artifact.name, 'From the pool.mov');
  const [stream] = JSON.parse(execFileSync(ffprobeBin(), ['-v', 'error', '-show_streams', '-of', 'json', path], { encoding: 'utf8' })).streams;
  assert.deepEqual([stream.codec_name, stream.profile, stream.nb_frames], ['prores', '4444', '30']);
  const [corner, middle] = pixels(path);
  assert(isSeeThrough(corner!) && middle![1]! > 200 && middle![3] === 255, `${corner} ${middle}`);

  const film = await finished(webm);
  assert.equal(film.artifact.name, 'Card.webm');
  const [webmCorner, webmMiddle] = pixels(film.path, ['-c:v', 'libvpx']);
  assert(isSeeThrough(webmCorner!) && webmMiddle![0]! > 200 && webmMiddle![3]! > 250, `${webmCorner} ${webmMiddle}`);

  const all = await archive(several);
  assert.equal(all.artifact.name, 'Harbour-mg.zip');
  assert.deepEqual([...all.entries.keys()], ['Title.mov', 'title (2).mov']);
  const [, blue] = pixels(write('second.mov', all.entries.get('title (2).mov')!));
  assert(blue![2]! > 200 && blue![0]! < 60, `${blue}`);

  // ── an editing project and the graphics that it names ─────────────────────

  const xml = await archive(await start({ format: 'fcpxml', nle: 'resolve', name: 'Harbour' }));
  assert.equal(xml.artifact.name, 'Harbour-resolve.zip');
  const document = xml.entries.get('Harbour-resolve.fcpxml')!.toString();
  const graphics = [...xml.entries.keys()].filter((name) => name.endsWith('.mov'));
  assert.equal(graphics.length, 2);
  for (const name of graphics) assert(document.includes(`file:./${name}`), name);
  assert.equal(xml.job.output, undefined);

  // One that cannot be rendered leaves a gap, and the person hears of it.
  const partly = await archive(await start({ format: 'fcpxml' }, broken));
  assert.deepEqual(partly.job.output, { failedGraphics: ['Bad'] });
  assert.equal(partly.entries.size, 2);

  // ── a draft ───────────────────────────────────────────────────────────────

  const draft = await archive(await start({ format: 'jianying', name: '--Harbour: "dawn"' }));
  assert.equal(draft.artifact.name, '--Harbour_ _dawn_-jianying.zip');
  const folder = 'Harbour_ _dawn_';
  assert.deepEqual(draft.job.output, { draftName: folder, videos: 5, audios: 1, captions: 0, warnings: [] });
  const names = [...draft.entries.keys()];
  assert(names.every((name) => name.startsWith(`${folder}/`) && !/[:*?"<>|\\]/.test(name)), names.join());
  const media = names.filter((name) => name.includes('/assets/'));
  assert.equal(names.length - media.length, 3, 'no backups and no list of other drafts');
  // The files themselves, each of them once, and none that the project does not use.
  const contents = media.map((name) => draft.entries.get(name)!);
  for (const original of [file('harbour.mp4'), file('photo.png'), join(MEDIA_ROOT, 'voice.wav')]) {
    assert.equal(contents.filter((data) => data.equals(readFileSync(original))).length, 1, original);
  }
  assert.equal(media.filter((name) => name.endsWith('.mov')).length, 2);
  assert.equal(media.length, 5);
  assert(isSeeThrough(pixels(write('graphic.mov', draft.entries.get(media.find((name) => name.endsWith('.mov'))!)!))[0]!));
  // Every path leads to one of them from wherever the folder is.
  const read = (name: string) => JSON.parse(draft.entries.get(`${folder}/${name}`)!.toString());
  for (const name of ['draft_content.json', 'draft_info.json']) {
    const { materials } = read(name);
    const paths = [...materials.videos, ...materials.audios].map(({ path: where }: { path: string }) => where);
    assert.equal(paths.length, 6);
    for (const where of paths) {
      assert(where.startsWith(`${DRAFT_FOLDER}/`), where);
      assert(media.includes(`${folder}/${where.slice(DRAFT_FOLDER.length + 1)}`), where);
    }
  }
  const { materials } = read('draft_content.json');
  assert.deepEqual([materials.videos[0].width, materials.videos[0].height], [320, 180], 'the size of the real file');
  const about = read('draft_meta_info.json');
  assert.deepEqual([about.draft_name, about.draft_fold_path, about.draft_root_path, about.draft_json_file], [folder, '', '', '']);
  for (const { file_Path: where } of about.draft_materials[0].value) assert(media.includes(`${folder}/${where.slice(2)}`), where);

  // ── cancelled in the middle ───────────────────────────────────────────────

  const long = await start({ format: 'motion_graphics', name: 'Long' }, await projectWith('Long', [
    { ...graphic('Slow', 0, card('red')), durationInFrames: 3000 }, graphic('Later', 0, card('blue')),
  ]));
  const jobOf = async () => (await call('get_job', { projectId: long.projectId, jobId: long.id })).job as Job;
  while (!(await jobOf()).processedFrames) await delay(50);
  assert.equal(((await call('cancel_job', { projectId: long.projectId, jobId: long.id })).job as Job).status, 'cancelled');
  assert.deepEqual(await artifactStore.list(long.projectId), []);
  const links = join(uploadDir(), 'export-references');
  assert.deepEqual(existsSync(links) ? readdirSync(links) : [], [], 'the links to originals are gone');

  // ── the check of a finished video ─────────────────────────────────────────

  const video = await finished(await start({ check: true, endFrameExclusive: 30, resolution: '480p' }));
  const found = await call('get_export_check', { projectId, artifactId: video.artifact.id, includePicture: true }, viewer);
  const { status, attempts, report, evidence } = found.check as unknown as ExportCheck;
  assert.equal(status, video.artifact.check);
  assert.equal(attempts, 1);
  assert(!report!.issues.some(({ code }) => /mismatch|missing/.test(code)), JSON.stringify(report!.issues));
  assert(Math.abs(report!.durationSeconds - 1) < 0.1);
  assert(Buffer.from(evidence!.base64, 'base64').byteLength > 1000, 'the cut at half a second');
  const brief = await call('get_export_check', { projectId, artifactId: video.artifact.id });
  assert.equal((brief.check as JsonObject).evidence, undefined, 'only for those who ask');
  await refused(call('get_export_check', { projectId, artifactId: all.artifact.id }), 'not_found', /without a check/);
  await refused(call('get_export_check', { projectId: broken, artifactId: video.artifact.id }), 'not_found');
  await call('delete_artifact', { projectId, artifactId: video.artifact.id });
  assert(!readdirSync(artifactStore.directory(projectId)).some((name) => name.startsWith(video.artifact.id)));
} finally {
  await disposeServeBundle();
}
assert.deepEqual(logged, []);
console.log('headless export-package.verify: ok');
