// The company's date format (Settings → Date format), applied everywhere a date is shown or typed. Dates are stored and sent as ISO text
// (2026-05-09); only what is on screen changes. App sets the format whenever the settings load or change, so any screen can call fd().
import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react';
import { readTypedDate, showDate } from '@shared';

let current = 'YYYY-MM-DD';
export const setDateFormat = (f: string) => { current = f; };
export const dateFormat = () => current;
/** An ISO date, written the way the company reads dates. */
export const fd = (iso: string | null | undefined): string => showDate(iso, current);
/** Every ISO date inside a sentence, written the company's way (messages from the engine carry dates as 2026-05-09). */
export const fdText = (s: string): string => s.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (iso) => showDate(iso, current));
const hint = () => (current === 'MM/DD/YYYY' ? 'MM/DD/YYYY' : current === 'DD/MM/YYYY' ? 'DD/MM/YYYY' : 'YYYY-MM-DD');

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  /** Set by <Field> when the date is wrong. */
  invalid?: boolean;
  describedBy?: string;
  /** ISO date, or empty. */
  value: string;
  /** Called with the ISO date when what is typed is a real date, or '' when the box is emptied. Half-typed text is not reported. Same shape as an input's change event. */
  onChange: (e: { target: { value: string } }) => void;
};

/**
 * A date box that is written in the company's format and keeps the browser's calendar one click away. Text that is not a real date is shown
 * as invalid while it is typed and is not passed on; leaving the box puts back the last real date, so what is on screen is always what the
 * form holds. It never silently turns 03/04 into the other day: the order is the company's, and is shown as the placeholder.
 */
export function DateInput({ value, onChange, className, disabled, invalid, describedBy, ...rest }: Props) {
  const [text, setText] = useState(fd(value));
  const [focus, setFocus] = useState(false);
  const native = useRef<HTMLInputElement>(null);
  // a value that arrives from outside (a different record, a reset) replaces what is typed, unless it is what the typing already means
  useEffect(() => { if (!focus && readTypedDate(text, current) !== value) setText(fd(value)); }, [value, focus, current]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!focus) setText(fd(value)); }, [current]); // eslint-disable-line react-hooks/exhaustive-deps
  const typedBad = text.trim() !== '' && readTypedDate(text, current) === null;
  return (
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', maxWidth: '100%' }}>
      <input {...rest} type="text" inputMode="numeric" autoComplete="off" disabled={disabled} placeholder={hint()} value={text} maxLength={12}
        className={[className, typedBad || invalid ? 'bad' : ''].filter(Boolean).join(' ') || undefined} aria-invalid={typedBad || invalid || rest['aria-invalid'] || undefined} aria-describedby={invalid ? describedBy : rest['aria-describedby']} title={typedBad ? `Not a date. Write it as ${hint()}.` : rest.title}
        style={{ width: 128, paddingRight: 28, ...rest.style }}
        onFocus={(e) => { setFocus(true); rest.onFocus?.(e); }}
        onChange={(e) => { setText(e.target.value); const iso = readTypedDate(e.target.value, current); if (iso) onChange({ target: { value: iso } }); else if (e.target.value.trim() === '') onChange({ target: { value: '' } }); }}
        onBlur={(e) => { setFocus(false); const iso = readTypedDate(text, current); setText(iso ? fd(iso) : fd(value)); rest.onBlur?.(e); }} />
      {!disabled && <>
        <button type="button" tabIndex={-1} aria-label="Pick a date from the calendar" title="Pick from calendar" onClick={() => native.current?.showPicker?.()}
          style={{ position: 'absolute', right: 2, width: 24, height: 24, padding: 0, border: 0, background: 'none', color: 'var(--muted)', cursor: 'pointer' }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>
        </button>
        <input ref={native} type="date" tabIndex={-1} aria-hidden="true" value={value} onChange={(e) => { onChange({ target: { value: e.target.value } }); setText(fd(e.target.value)); }}
          style={{ position: 'absolute', right: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      </>}
    </span>
  );
}
