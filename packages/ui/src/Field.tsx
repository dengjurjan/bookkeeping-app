// The one way to show a field that is not valid. The box gets a muted danger border and tint, a small "!" sits in its right corner, and the
// reason appears in a popup when the pointer is over the box (or it has the keyboard focus). There is no message under the box, so the
// form does not jump when a problem appears. The reason is also given to screen readers (aria-invalid + aria-describedby).
// Wrap any single box in <Field>; pass the problem as `error`, or the whole list of problems and the field's path in it.
import { cloneElement, isValidElement, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Issue } from './api.ts';
import { fdText } from './dates.tsx';

/** The first problem the engine reported for this path (for example `lines.2.debit`), if any. */
export const issueAt = (issues: Issue[], path: string): string | undefined => issues.find((i) => i.path === path)?.message;

type Props = {
  /** The visible label above the box. Leave out when the box sits in a table column or has its own label. */
  label?: ReactNode;
  /** What is wrong, in words. Empty or missing means the field is fine. */
  error?: string | null;
  /** Or: every problem on the form, and where this field is in it. `error` wins when both are given. */
  issues?: Issue[];
  path?: string;
  /** No wrapper element around the label: the label (if any) and the box are placed straight into the parent, e.g. a table cell. */
  bare?: boolean;
  className?: string;
  /** One box: an input, a textarea, or a component that takes `invalid` (Combobox, DateInput). */
  children: ReactElement<{ className?: string }>;
};

export function Field({ label, error, issues, path, bare, className, children }: Props) {
  const id = useId();
  const message = fdText(error ?? (issues && path ? issueAt(issues, path) : undefined) ?? '');
  const bad = message !== '';
  const wrap = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<{ left: number; top: number; up: boolean } | null>(null);
  const show = () => {
    const r = wrap.current?.getBoundingClientRect(); if (!r) return;
    const up = window.innerHeight - r.bottom < 90;
    setTip({ left: Math.min(r.right, window.innerWidth - 8), top: up ? r.top : r.bottom, up });
  };
  useLayoutEffect(() => { if (!bad) setTip(null); }, [bad]);

  const box = !isValidElement(children) ? children : typeof children.type === 'string'
    ? cloneElement(children as ReactElement<Record<string, unknown>>, {
      className: [(children.props as { className?: string }).className, bad ? 'bad' : ''].filter(Boolean).join(' ') || undefined,
      'aria-invalid': bad ? true : undefined,
      'aria-describedby': bad ? `${id}-err` : undefined,
    })
    : cloneElement(children as ReactElement<Record<string, unknown>>, { invalid: bad, describedBy: bad ? `${id}-err` : undefined });
  const fullWidth = (() => {
    const p = (isValidElement(children) ? children.props : {}) as { style?: { width?: unknown }; width?: unknown };
    return p.style?.width === '100%' || p.width === '100%';
  })();
  const boxed = (
    <span ref={wrap} className={'fieldbox' + (bad ? ' invalid' : '') + (fullWidth ? ' block' : '')}
      onMouseEnter={bad ? show : undefined} onMouseLeave={() => setTip(null)} onFocusCapture={bad ? show : undefined} onBlurCapture={() => setTip(null)}>
      {box}
      {bad && <span className="fieldflag" aria-hidden="true">!</span>}
      {bad && <span className="sronly" id={`${id}-err`}>{message}</span>}
      {bad && tip && createPortal(
        <div className="fieldtip" role="tooltip" style={{ left: tip.left, ...(tip.up ? { bottom: window.innerHeight - tip.top + 8 } : { top: tip.top + 8 }) }}>{message}</div>,
        wrap.current?.closest('dialog') ?? document.body)} {/* inside an open dialog, or it would be drawn behind it */}
    </span>
  );
  if (bare) return <>{label !== undefined && <label className="f">{label}</label>}{boxed}</>;
  return <div className={className}>{label !== undefined && <label className="f">{label}</label>}{boxed}</div>;
}
