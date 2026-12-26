import type { CSSProperties } from 'react';
import { REPOSITORY_URL } from '../../shared/brand';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { Icon } from './icons';

/** The licence asks that everybody who uses this version can get its source code. */
export function DashboardHeaderLinks() {
  const t = useT();
  return (
    <a
      href={REPOSITORY_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('GitHub 仓库')}
      data-tip={t('GitHub 仓库')}
      data-cc-titlebar-control="true"
      className="cc-header-btn cc-tip cc-tip-r"
      style={githubLink}
    >
      <Icon name="github" size={16} />
    </a>
  );
}

const githubLink: CSSProperties = {
  background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer', padding: 6, borderRadius: 6,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none',
};
