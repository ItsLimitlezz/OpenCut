// What the rights of a key are called, in words for people who never made one.
import type { AgentKeyScope } from '../../shared/agent-keys';
import type { useT } from '../i18n/locale';

type T = ReturnType<typeof useT>;

export function scopeName(t: T, scope: AgentKeyScope): string {
  switch (scope) {
    case 'read': return t('查看');
    case 'propose': return t('提出修改建议');
    case 'edit': return t('直接修改');
    case 'upload': return t('上传素材');
    case 'export': return t('导出视频');
    case 'create': return t('创建新工程');
    case 'review': return t('自行批准');
    case 'import': return t('读取服务器文件夹');
    case 'agent': return t('使用服务器的 Agent');
  }
}

export function scopeNote(t: T, scope: AgentKeyScope): string {
  switch (scope) {
    case 'read': return t('查看工程、时间线和画面，并下载导出的视频。始终需要。');
    case 'propose': return t('建议会出现在编辑器的“修改建议”中，由你决定是否采用。');
    case 'edit': return t('无需询问即可修改工程。修改前的状态会保留在历史版本中。');
    case 'upload': return t('把文件发送到服务器并加入工程。');
    case 'export': return t('在服务器上渲染视频，也可以删除已导出的视频。');
    case 'create': return t('新建属于你的工程。');
    case 'review': return t('批准或拒绝修改建议。');
    case 'import': return t('从服务器上已批准的文件夹中导入素材。');
    case 'agent': return t('启动在服务器上运行的 Agent。');
  }
}

/** For the rights that take a decision away from the person, or cost money. */
export function scopeWarning(t: T, scope: AgentKeyScope, isAdmin: boolean): string | undefined {
  if (scope === 'agent') return t('这会花费服务器的钱：Agent 使用服务器上保存的 API 密钥。');
  if (scope !== 'review') return undefined;
  return isAdmin
    ? t('它将不再询问你：可以自行批准修改，也可以批准服务器 Agent 的付费操作，这会花钱。')
    : t('它将不再询问你：可以自行批准修改建议。');
}
