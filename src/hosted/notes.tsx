import type { CSSProperties, ReactNode } from 'react';
import { theme, themeAlpha } from '../theme';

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
      style={isMain ? { ...button, background: theme.accent, color: theme.onAccent } : button}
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
      className="cc-hosted-touch"
      style={{
        position: 'fixed', bottom: 8, left: '50%', width: 'max-content', transform: 'translateX(-50%)', zIndex: 150,
        display: 'flex', alignItems: 'center', gap: 12, maxWidth: 'min(720px, 92vw)', padding: '8px 14px',
        borderRadius: 6, background: theme.panelAlt, color: theme.text, border: `0.5px solid ${theme.border}`,
        boxShadow: `0 8px 28px ${themeAlpha.shadow(0.35)}`, fontSize: 12.5, lineHeight: 1.4,
        fontFamily: 'Geist, system-ui, sans-serif',
      }}
    >
      <span>{text}</span>
      {children}
    </div>
  );
}
