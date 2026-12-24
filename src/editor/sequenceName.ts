import type { useT } from '../i18n/locale';

/** The editor names new sequences in Chinese in the document. Everybody sees those names in their own language. */
export function sequenceName(name: string, t: ReturnType<typeof useT>): string {
  const copy = /^(.+) 副本$/.exec(name);
  if (copy) return `${sequenceName(copy[1]!, t)} ${t('副本')}`;
  if (name === '竖屏') return t('竖屏');
  const number = /^序列 (\d+)$/.exec(name)?.[1];
  return number ? t('序列 {n}', { n: number }) : name;
}
