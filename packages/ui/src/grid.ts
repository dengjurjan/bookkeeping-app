// Spreadsheet habits for the line grids: Enter moves down a row (adding one at the end), Shift+Enter moves up, and a block copied
// from a spreadsheet can be pasted into the grid. Nothing here decides anything; it only moves focus and fills in boxes,
// and the engine still checks every value.
import type { ClipboardEvent, KeyboardEvent } from 'react';

const controlsIn = (tr: Element) => [...tr.querySelectorAll<HTMLElement>('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')];

/** Put the cursor in the same column of another row. */
function focusCell(tr: Element | null, col: number): boolean {
  if (!tr) return false;
  const c = controlsIn(tr)[col];
  if (!c) return false;
  c.focus();
  if (c instanceof HTMLInputElement) c.select();
  return true;
}

/** Enter in a text box moves to the row below (a new one after the last row); Shift+Enter moves up. Ctrl or Cmd+Enter is left alone: that posts. */
export function gridEnter(e: KeyboardEvent, addRow: () => void) {
  if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
  const el = e.target as HTMLElement;
  if (!(el instanceof HTMLInputElement)) return; // a drop-down keeps its own Enter
  const tr = el.closest('tr');
  if (!tr) return;
  const col = controlsIn(tr).indexOf(el);
  e.preventDefault();
  if (e.shiftKey) { focusCell(tr.previousElementSibling, col); return; }
  if (focusCell(tr.nextElementSibling, col)) return;
  addRow();
  const body = tr.parentElement!;
  const before = body.children.length;
  // wait for the new row to be drawn (a timer, not an animation frame: those pause in a hidden window)
  let tries = 0;
  const wait = () => { if (body.children.length > before) focusCell(body.lastElementChild, col); else if (++tries < 20) setTimeout(wait, 15); };
  setTimeout(wait, 0);
}

/** Rows and cells from text copied out of a spreadsheet (tabs between cells, line breaks between rows). */
export function parseGrid(text: string): string[][] {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').map((r) => r.split('\t'));
}

/** Numbers pasted from a spreadsheet often carry a currency sign, spaces or thousands separators. */
export const pastedNumber = (v: string) => v.trim().replace(/^[$€£]\s*/, '').replace(/[\s,]/g, '');

/**
 * Pasting more than one cell fills the grid starting at the cell that has the cursor. A single value pastes normally.
 * `apply` receives the starting row and column and the cells, and updates the editor's own state.
 */
export function gridPaste(e: ClipboardEvent, apply: (row: number, col: number, cells: string[][]) => void) {
  const text = e.clipboardData.getData('text/plain');
  if (!/[\t\n]/.test(text.replace(/\n+$/, ''))) return;
  const el = e.target as HTMLElement;
  const tr = el.closest('tr');
  if (!tr || !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
  e.preventDefault();
  apply([...tr.parentElement!.children].indexOf(tr), controlsIn(tr).indexOf(el), parseGrid(text));
}
