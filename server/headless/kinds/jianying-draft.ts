// A draft for JianYing or CapCut as an archive that works on the computer where it is unpacked.
//
// The desktop app writes a draft into the folder of the program on the same machine, with full paths in it.
// Here the same exporter writes it into the folder of the job, and then every path is replaced: the media
// lies inside the draft, and the program itself knows a placeholder for the folder of the open draft.
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, extname, join, relative, sep } from 'node:path';
import { exportJianyingDraft, runCapcut } from '../../external-agent/jianying-export.ts';
import { probeMediaMicros } from '../../external-agent/jianying-export-timing.ts';
import { ffprobeBin } from '../../media-binaries.ts';
import type { JsonObject } from '../contract.ts';
import { writeZip, type ZipEntry } from '../zip.ts';
import { assertSpaceFor, mediaFileOf, type PackageInput, portableName } from './export-package.ts';
import { type ExportResult, outputFile, publicMessage } from './export.ts';
import { graphicRenderer, packingProgress, type Update } from './graphic-render.ts';

/**
 * JianYing and CapCut put the folder of the open draft in its place. It is a constant of the program and not
 * documented by its maker; other tools that make drafts for another computer rely on it too.
 */
export const DRAFT_FOLDER = '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##';

/** The rest of what the exporter leaves are backups and an index of the draft folder, with the paths of the server. */
const DOCUMENTS = ['draft_content.json', 'draft_info.json', 'draft_meta_info.json'];

const MAX_WARNINGS = 20;

/** Where the draft lives. The program writes these itself when it finds the draft. */
const OWN_LOCATION = ['draft_fold_path', 'draft_root_path', 'draft_json_file'];

/** A document of the draft without the paths of the server. Throws rather than letting one of `workFolder` through. */
export function portableDocument(name: string, text: string, draftPath: string, workFolder: string): string {
  // The list of media takes only a relative path, the timeline only the placeholder.
  const folder = name === 'draft_meta_info.json' ? '.' : DRAFT_FOLDER;
  const replaced = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.startsWith(draftPath + sep) ? `${folder}/${relative(draftPath, value).split(sep).join('/')}` : value;
    }
    if (Array.isArray(value)) return value.map(replaced);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, OWN_LOCATION.includes(key) ? '' : replaced(entry)]));
  };
  const portable = JSON.stringify(replaced(JSON.parse(text)));
  if (portable.includes(JSON.stringify(workFolder).slice(1, -1))) throw new Error(`${name} still names a folder of the server`);
  return portable;
}

/**
 * capcut-cli copies every file into the draft, and reads it as a whole when a clip uses it again. It gets a
 * tiny file instead that holds the path of the real one, which then goes straight into the archive.
 */
async function standIns(folder: string) {
  const directory = join(folder, 'media');
  await mkdir(directory);
  const probe = join(folder, 'ffprobe.sh');
  const quoted = `'${ffprobeBin().replaceAll("'", `'\\''`)}'`;
  await writeFile(probe, `#!/bin/sh\n# Looks at the file that a stand-in names.\nfor last do :; done\nexec ${quoted} -v quiet -print_format json -show_streams -show_format "$(cat "$last")"\n`);
  await chmod(probe, 0o700);
  const known = new Map<string, string>();
  return {
    probe,
    /** Writes the stand-in for `real` to `path`. */
    async write(real: string, path: string): Promise<void> {
      await writeFile(path, real);
      known.set(real, path);
    },
    /** One per file, with the name that the person gave the clip. */
    async of(real: string, name: string): Promise<string> {
      const there = known.get(real);
      if (there) return there;
      const extension = /^\.[a-z0-9]{1,8}$/.exec(extname(real).toLowerCase())?.[0] ?? '';
      const label = portableName(basename(name, extname(name)), 'media');
      const path = join(directory, `${label} (${known.size + 1})${extension}`);
      await this.write(real, path);
      return path;
    },
    async realFileOf(path: string): Promise<string> {
      const real = await readFile(path, 'utf8');
      if (!known.has(real)) throw new Error('the draft holds a file that nobody put there');
      return real;
    },
  };
}

/** The version in package.json, started without npx, which would ask the network. */
function installedCapcut(args: readonly string[]) {
  const script = join(createRequire(import.meta.url).resolve('capcut-cli/package.json'), '..', 'dist', 'index.js');
  return { executable: process.execPath, args: [script, ...args] };
}

async function filesIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

type DraftInput = Extract<PackageInput, { format: 'jianying' }>;

export async function writeDraft({ draftName, payload }: DraftInput, folder: string, update: Update): Promise<ExportResult> {
  await assertSpaceFor(payload.items.map(({ src }) => src), folder);
  const media = await standIns(folder);
  const warnings: string[] = [];
  const items = [];
  for (const item of payload.items) {
    if (item.kind === 'graphic') {
      items.push(item);
      continue;
    }
    // The exporter would take any path of this machine.
    const file = mediaFileOf(item.src);
    if (file) items.push({ ...item, src: await media.of(file, item.name) });
    else warnings.push(`${item.name}: this media cannot go into a draft`);
  }

  const graphics = payload.items.filter(({ kind }) => kind === 'graphic');
  const totalFrames = graphics.reduce((sum, { graphic }) => sum + graphic!.item.durationInFrames, 0);
  const render = graphicRenderer('prores', totalFrames, folder, update);
  const rendered = join(folder, 'graphics');
  await mkdir(rendered);
  let count = 0;

  const drafts = join(folder, 'drafts');
  await mkdir(drafts);
  update({ phase: 'preparing' });
  const packing = packingProgress(update);
  const draft = await exportJianyingDraft({ ...payload, items, draftName, draftsDir: drafts }, {
    platform: 'win32', // Its names work everywhere.
    run(args) {
      packing(); // The graphics are ready when this begins.
      return runCapcut(args, { ffprobe: media.probe, launcher: installedCapcut });
    },
    probeDuration: async (file) => probeMediaMicros(await media.realFileOf(file)),
    async renderGraphic(state, standIn) {
      const file = join(rendered, `${count += 1}.mov`);
      await render(state, file);
      await media.write(file, standIn);
    },
  });
  if (!draft.ok) throw new Error(draft.error || 'The draft could not be made.');

  async function* entries(): AsyncGenerator<ZipEntry> {
    for (const name of DOCUMENTS) {
      const text = portableDocument(name, await readFile(join(draft.draftPath, name), 'utf8'), draft.draftPath, folder);
      yield { name: `${draft.draftName}/${name}`, content: { text } };
    }
    for (const path of await filesIn(join(draft.draftPath, 'assets'))) {
      const name = [draft.draftName, ...relative(draft.draftPath, path).split(sep)].join('/');
      const file = await media.realFileOf(path);
      yield { name, content: { file } };
      if (file.startsWith(rendered + sep)) await rm(file, { force: true });
    }
  }
  await writeZip(outputFile(folder, 'zip'), entries(), packing);
  const { addedVideos: videos, addedAudios: audios, captions } = draft;
  warnings.push(...draft.warnings);
  return {
    codec: 'zip',
    output: {
      draftName: draft.draftName, videos, audios, captions, warnings: warnings.slice(0, MAX_WARNINGS).map((message) => publicMessage({ message })),
    } satisfies JsonObject,
  };
}
