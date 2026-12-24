import { reported } from '../hosted/reported';
import { messageOf } from '../hosted/retry';
import { useT } from '../i18n/locale';
import { errorText } from '../i18n/message';
import { purgeProjectCascade } from '../persist/mediaCleanup';
import { randomProjectName } from '../persist/projectName';
import {
  createProject,
  duplicateProject,
  renameProject,
  restoreProject,
} from '../persist/projectStore';
import { buildProjectExport, importProjectPackage } from '../persist/projectTransfer';
import { emptyProjectDoc, navigateTo } from './appShell';

type Translate = (zh: string, params?: Record<string, string | number>) => string;

export interface DashboardActions {
  onOpen: (id: string) => void;
  onNew: () => Promise<void>;
  onRename: (id: string, name: string) => Promise<void>;
  onDuplicate: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onExport: (id: string, name: string) => Promise<string>;
  onImport: (file: File) => Promise<string>;
  onRestore: (id: string) => Promise<void>;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function exportProject(t: Translate, id: string, name: string): Promise<string> {
  const result = await buildProjectExport(id, name);
  downloadBlob(result.blob, result.filename);
  return result.mediaMissing.length
    ? t('已导出「{name}」;{n} 个素材两端都取不到,未随包', { name, n: result.mediaMissing.length })
    : t('已导出「{name}」(含 {n} 个素材)', { name, n: result.mediaTotal });
}

async function importProject(t: Translate, file: File, refresh: () => Promise<void>): Promise<string> {
  try {
    const result = await importProjectPackage(file);
    await refresh();
    return result.mediaMissing.length
      ? t('已导入「{name}」;缺 {n} 个素材({list})', {
        name: result.meta.name,
        n: result.mediaMissing.length,
        list: result.mediaMissing.map((source: string) => source.split('/').pop()).join(t('、')),
      })
      : t('已导入「{name}」(素材 {a}/{b})', {
        name: result.meta.name,
        a: result.mediaRestored,
        b: result.mediaTotal,
      });
  } catch (error) {
    return t('导入失败:{error}', { error: errorText(messageOf(error)) });
  }
}

export function useDashboardActions(refresh: () => Promise<void>): DashboardActions {
  const t = useT();
  return {
    onOpen: (id) => navigateTo(`#/editor/${id}`),
    onNew: async () => {
      await reported(createProject(randomProjectName(), emptyProjectDoc()).then(async (project) => {
        await refresh();
        navigateTo(`#/editor/${project.id}`);
      }));
    },
    onRename: async (id, name) => { if (await reported(renameProject(id, name))) refresh(); },
    onDuplicate: async (id) => { if (await reported(duplicateProject(id))) refresh(); },
    onDelete: async (id) => { await purgeProjectCascade(id); refresh(); },
    onExport: (id, name) => exportProject(t, id, name),
    onImport: (file) => importProject(t, file, refresh),
    onRestore: async (id) => { if (await reported(restoreProject(id))) await refresh(); },
  };
}
