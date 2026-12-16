// A visible label that is not tied to its field leaves the field without a name for a screen reader (it hears "edit text", not "Password"). Most screens write
// `<label className="f">Name</label>` straight above the field, without `htmlFor`. This ties each such label to the first field after it in the same block, once
// the screen is drawn and again whenever the page changes, so a screen added later is covered too. A label that already has `for`, wraps its field, or whose
// field already has a name of its own is left alone.
const FIELD = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]), select, textarea, [role=combobox]';
let counter = 0;

const hasName = (el: Element, root: Document) => {
  if (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')) return true;
  if (el.closest('label')) return true;
  const id = el.getAttribute('id');
  return !!id && root.querySelector(`label[for="${CSS.escape(id)}"]`) !== null;
};

/** Ties every unattached label under `root` to its field. Returns how many it tied. */
export function tieLabels(root: Document = document): number {
  let tied = 0;
  for (const label of root.querySelectorAll<HTMLLabelElement>('label:not([for])')) {
    if (label.querySelector(FIELD)) continue; // it wraps its field
    const block = label.parentElement;
    if (!block) continue;
    const field = [...block.querySelectorAll(FIELD)].find((f) => (label.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !hasName(f, root));
    if (!field) continue;
    if (!field.id) field.id = `lbl-${++counter}`;
    label.htmlFor = field.id;
    tied++;
  }
  return tied;
}

/** Keeps labels tied as the page changes (one pass per animation frame at most). Returns the function that stops it. */
export function keepLabelsTied(root: Document = document): () => void {
  let queued = false;
  const run = () => { queued = false; tieLabels(root); };
  const schedule = () => { if (queued) return; queued = true; (window.requestAnimationFrame ?? ((f: () => void) => setTimeout(f, 16)))(run); };
  const observer = new MutationObserver(schedule);
  observer.observe(root.body, { childList: true, subtree: true });
  schedule();
  return () => observer.disconnect();
}
