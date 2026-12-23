import type { InputHTMLAttributes } from 'react';

/** An account code as people read it: eight digits as ####-####. Anything that is not all digits (a short code, a code with letters) is shown as it is. */
export const formatCode = (raw: string): string => (/^\d{5,}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw);
/** What the person typed, back to the code the engine stores: the hyphen is only for the eye. */
export const parseCode = (shown: string): string => (/^[\d-]*$/.test(shown) ? shown.replace(/-/g, '') : shown);

/** The code box: the person types digits, the hyphen after the fourth appears by itself, and the value handed back is the plain code (no hyphen). */
export function AccountCodeInput({ value, onChange, invalid, describedBy, className, ...rest }: { value: string; onChange: (code: string) => void; invalid?: boolean; describedBy?: string } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  // a Field around a component (not a plain input) hands over `invalid` and `describedBy`; they become the input's own aria attributes
  return <input inputMode="numeric" autoComplete="off" {...rest} className={[className, invalid ? 'bad' : ''].filter(Boolean).join(' ') || undefined} aria-invalid={invalid ? true : undefined} aria-describedby={describedBy}
    value={formatCode(value)} onChange={(e) => onChange(parseCode(e.target.value))} />;
}
