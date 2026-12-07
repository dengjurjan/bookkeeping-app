import { useState } from 'react';
import type { CSSProperties, InputHTMLAttributes } from 'react';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  /** set by Field when the value is not valid */
  invalid?: boolean; describedBy?: string;
};

/**
 * A password box with an eye at its right end. The password is readable only while the eye is held down (mouse, finger, or Space/Enter on the
 * focused eye) and is hidden again the moment it is let go, the pointer leaves, or the box loses focus, so it is never left showing on screen.
 */
export function PasswordInput({ style, className, invalid, describedBy, disabled, ...rest }: Props) {
  const [shown, setShown] = useState(false);
  const { width, display, marginTop, marginBottom, ...inputStyle } = (style ?? {}) as CSSProperties;
  const wrapStyle: CSSProperties = { width, marginTop, marginBottom, display: display ?? (width === '100%' ? 'block' : 'inline-block') };
  const hide = () => setShown(false);
  return (
    <span className="pwbox" style={wrapStyle}>
      <input {...rest} type={shown ? 'text' : 'password'} disabled={disabled} className={['pw', className].filter(Boolean).join(' ')}
        style={{ ...inputStyle, width: width === undefined ? undefined : '100%' }}
        aria-invalid={invalid ? true : rest['aria-invalid']} aria-describedby={describedBy ?? rest['aria-describedby']}
        onBlur={(e) => { hide(); rest.onBlur?.(e); }} />
      <button type="button" className={'pweye' + (shown ? ' on' : '')} disabled={disabled} aria-label="Hold to show the password" title="Hold to show the password"
        onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the pointer is not capturable: leaving the eye hides the password instead */ } setShown(true); }}
        onPointerUp={hide} onPointerCancel={hide} onPointerLeave={hide} onLostPointerCapture={hide} onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setShown(true); } }} onKeyUp={hide} onBlur={hide}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M1 8s2.4-4.5 7-4.5S15 8 15 8s-2.4 4.5-7 4.5S1 8 1 8z" /><circle cx="8" cy="8" r="2.1" />
        </svg>
      </button>
    </span>
  );
}
