// Column widths the person drags, kept on this computer so the next session starts where the last one ended.
import { useState } from 'react';

const MIN = 60;
const STEP = 16;

function read(key: string | undefined): number[] | null {
  if (!key) return null;
  try {
    const v = JSON.parse(localStorage.getItem(`cols.${key}`) ?? 'null');
    return Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === 'number' && n >= MIN) ? v : null;
  } catch { return null; }
}

export function useColumnWidths(key: string | undefined) {
  const [widths, setWidths] = useState<number[] | null>(() => read(key));
  const save = (next: number[]) => {
    setWidths(next);
    try { localStorage.setItem(`cols.${key}`, JSON.stringify(next)); } catch { /* the choice just is not remembered */ }
  };
  return { widths, save };
}

const px = (v: string) => parseFloat(v) || 0;

/** How wide one cell must be to show what it holds on a single line. A box counts as the words in it, plus the buttons beside it. */
function needed(cell: HTMLElement): number {
  const style = getComputedStyle(cell);
  const pad = px(style.paddingLeft) + px(style.paddingRight);
  const input = cell.querySelector('input');
  if (input) {
    const box = getComputedStyle(input);
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) ctx.font = `${box.fontWeight} ${box.fontSize} ${box.fontFamily}`;
    const words = ctx ? ctx.measureText(input.value).width : input.value.length * 8;
    const beside = [...cell.querySelectorAll('button')].reduce((sum, b) => sum + b.getBoundingClientRect().width + px(getComputedStyle(b).marginLeft), 0);
    return pad + words + px(box.paddingLeft) + px(box.paddingRight) + px(box.borderLeftWidth) + px(box.borderRightWidth) + beside + 2;
  }
  const before = cell.style.whiteSpace;
  cell.style.whiteSpace = 'nowrap';
  const range = document.createRange();
  let left = Infinity, right = -Infinity;
  for (const node of cell.childNodes) {
    if (node instanceof Element && node.classList.contains('colhandle')) continue;
    range.selectNode(node);
    const r = range.getBoundingClientRect?.();
    if (r && r.width) { left = Math.min(left, r.left); right = Math.max(right, r.right); }
  }
  cell.style.whiteSpace = before;
  return pad + (right > left ? right - left : 0) + 1;
}

/** The drag edge of one header cell: drag it, double-click it to fit what the column holds, or focus it and use the arrows. */
export function ColumnHandle({ name, col, columns }: { name: string; col: number; columns: ReturnType<typeof useColumnWidths> }) {
  // the widths as they are now: the kept ones, or what the browser drew before anything was ever dragged
  const measure = (el: HTMLElement) => {
    const cells = [...el.closest('tr')!.children] as HTMLElement[];
    return columns.widths?.length === cells.length ? [...columns.widths] : cells.map((c) => Math.max(MIN, Math.ceil(c.getBoundingClientRect().width)));
  };
  const resized = (from: number[], by: number) => from.map((w, i) => (i === col ? Math.max(MIN, Math.round(w + by)) : w));
  return (
    <span role="separator" aria-orientation="vertical" aria-label={`Width of ${name}`} tabIndex={0} className="colhandle"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.preventDefault(); e.stopPropagation();
        const from = measure(e.currentTarget);
        const cells = [...e.currentTarget.closest('table')!.querySelectorAll('tr')].map((tr) => tr.children[col] as HTMLElement | undefined).filter((c): c is HTMLElement => !!c);
        const fit = Math.max(MIN, Math.ceil(Math.max(...cells.map(needed))));
        columns.save(from.map((w, i) => (i === col ? fit : w)));
      }}
      onKeyDown={(e) => {
        const by = e.key === 'ArrowRight' ? STEP : e.key === 'ArrowLeft' ? -STEP : 0;
        if (by) { e.preventDefault(); columns.save(resized(measure(e.currentTarget), by)); }
      }}
      onPointerDown={(e) => {
        e.preventDefault(); e.stopPropagation();
        const from = measure(e.currentTarget), start = e.clientX;
        const move = (m: PointerEvent) => columns.save(resized(from, m.clientX - start));
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
      }} />
  );
}
