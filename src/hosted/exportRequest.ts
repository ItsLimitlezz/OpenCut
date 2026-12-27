// What the hosted editor asks the server to export for each kind of output of the export dialog.
import { exportMediaExtension } from '../export/exportMediaExtension';
import type { ExportTab, UseExportWorkflowOptions } from '../export/exportWorkflowTypes';
import { sanitizeFileName } from '../media/fileName';
import { onOwnMachine } from './availability';

/** Subtitles and an editing project without films in it are only text, which the browser writes itself. */
export function exportsOnServer(tab: ExportTab, includeMg: boolean): boolean {
  return !onOwnMachine() && tab !== 'subtitles' && (tab !== 'xml' || includeMg);
}

type RequestOptions = Pick<
  UseExportWorkflowOptions,
  'base' | 'tab' | 'codec' | 'mgCodec' | 'mgItems' | 'nleFormat' | 'resolution' | 'fps' | 'requestedVideoBitrate' | 'timelineId' | 'autoCheck'
> & { readonly state: { readonly fps: number } };

/** The name of the file, as the server makes it too. */
export function serverExportName({ base, tab, codec, mgCodec, mgItems, nleFormat }: Pick<RequestOptions, 'base' | 'tab' | 'codec' | 'mgCodec' | 'mgItems' | 'nleFormat'>): string {
  if (tab === 'video') return `${base}.${exportMediaExtension('video', codec)}`;
  if (tab === 'audio') return `${base}.${exportMediaExtension('audio', 'mp3')}`;
  if (tab === 'mg') {
    return mgItems.length === 1
      ? `${sanitizeFileName(mgItems[0]!.name, 'clip')}.${exportMediaExtension('video', mgCodec ?? 'prores')}`
      : `${base}-mg.zip`;
  }
  return `${base}-${tab === 'jianying' ? 'jianying' : nleFormat === 'fcp_xml_resolve' ? 'resolve' : 'premiere'}.zip`;
}

/** The arguments of start_export, without the project. */
export function serverExportArguments(options: RequestOptions): Record<string, unknown> {
  const { base, tab, codec, fps, resolution, state, requestedVideoBitrate, timelineId } = options;
  const common = { name: base, ...(timelineId ? { timelineId } : {}) };
  switch (tab) {
    case 'audio': return { ...common, format: 'audio', codec: 'mp3' };
    // A single one has a name of its own.
    case 'mg': return { ...common, name: options.mgItems.length === 1 ? undefined : base, format: 'motion_graphics', codec: options.mgCodec ?? 'prores' };
    case 'xml': return { ...common, format: 'fcpxml', nle: options.nleFormat === 'fcp_xml_resolve' ? 'resolve' : 'premiere' };
    case 'jianying': return { ...common, format: 'jianying' };
    default: return {
      ...common, format: 'video', codec, resolution,
      ...(fps === state.fps ? {} : { fps }),
      ...(requestedVideoBitrate === undefined ? {} : { videoBitrate: requestedVideoBitrate }),
      ...(options.autoCheck ? { check: true } : {}),
    };
  }
}
