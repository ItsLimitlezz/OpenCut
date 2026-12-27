import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/locale';
import { theme, themeAlpha } from '../../theme';
import { Icon } from '../icons';

const COPY_FEEDBACK_MS = 1_600;

/** Something that people need elsewhere, such as a command, an address or a code, with a button that copies it. */
export function ValueRow({ label, value, href, kind }: {
  label: string; value: string; href?: string; kind?: 'command' | 'code';
}) {
  return (
    <div style={valueRow}>
      <span style={valueLabel}>{label}</span>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" style={valueLink} title={value}>
          <code style={valueCode}>{value}</code>
        </a>
      ) : <code tabIndex={0} style={{ ...valueCode, ...(kind ? KIND[kind] : {}) }}>{value}</code>}
      <CopyButton value={value} />
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async (): Promise<void> => {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('failed');
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), COPY_FEEDBACK_MS);
  };
  const label = state === 'copied' ? t('已复制') : state === 'failed' ? t('复制失败') : t('复制内容');
  return (
    <button type="button" onClick={() => { void copy(); }} title={label} aria-label={label} style={copyButton}>
      <Icon name={state === 'copied' ? 'check' : 'copy'} size={11} />
      {label}
    </button>
  );
}

const valueRow: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 };
const valueLabel: React.CSSProperties = { width: 52, flex: '0 0 52px', color: theme.textDim, fontSize: 10.5 };
const valueLink: React.CSSProperties = { minWidth: 0, flex: 1, color: theme.accent, textDecoration: 'underline' };
const valueCode: React.CSSProperties = {
  display: 'block', minWidth: 0, overflow: 'hidden', color: 'inherit', fontFamily: 'Geist Mono, ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 10.5, lineHeight: 1.45, textOverflow: 'ellipsis', whiteSpace: 'nowrap', userSelect: 'all',
};
const KIND: Record<'command' | 'code', React.CSSProperties> = {
  // All of it: whoever types it in a terminal has to read it.
  command: { flex: 1, color: theme.textStrong, fontSize: 12, fontWeight: 700, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  code: { color: theme.textStrong, fontSize: 14, fontWeight: 700, letterSpacing: '0.08em' },
};
const copyButton: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4, flex: '0 0 auto', minHeight: 24,
  padding: '2px 6px', border: `0.5px solid ${theme.border}`, borderRadius: 4,
  background: themeAlpha.ink(0.04), color: theme.textMuted, cursor: 'pointer', fontSize: 10,
};
