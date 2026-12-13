// The "add" button: a plus and the one noun, as in "+ Mailbox" or "+ User". It is the page's one primary action for making a new thing.
export function AddBtn({ noun, onClick, disabled, title }: { noun: string; onClick: () => void; disabled?: boolean; title?: string }) {
  return (
    <button type="button" className="btn primary addbtn" onClick={onClick} disabled={disabled} title={title ?? `New ${noun.toLowerCase()}`}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>{noun}
    </button>
  );
}
