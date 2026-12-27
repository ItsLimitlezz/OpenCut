import type { CSSProperties, ReactNode } from 'react';
import { theme } from '../theme';

const button: CSSProperties = {
  flexShrink: 0, padding: '6px 14px', borderRadius: 6, border: `0.5px solid ${theme.border}`,
  background: 'transparent', color: theme.text, fontSize: 12.5, cursor: 'pointer', whiteSpace: 'nowrap',
};

export function NoteButton({ children, onClick, isMain, disabled }: {
  children: ReactNode; onClick: () => void; isMain?: boolean; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{ ...button, ...(isMain ? { background: theme.accent, color: theme.onAccent } : {}), ...(disabled ? { opacity: 0.5, cursor: 'default' } : {}) }}
    >
      {children}
    </button>
  );
}

/** One line at the bottom of the page, below the toasts, that stays as long as it is true. */
export function Note({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div
      role="status"
      className="cc-hosted-note cc-hosted-touch"
    >
      <span>{text}</span>
      {children}
    </div>
  );
}
