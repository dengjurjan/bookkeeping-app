// Dropping a bank or card statement on the Bank screen: the engine says what it is (bank or card, which bank, which account), then
//  - no account of that kind exists: one is created, named so that the next statement finds it again
//  - one account fits: the statement goes to it
//  - several fit: the person chooses, with the best match marked
// and the import wizard starts with the file and the account already chosen. The person can still change the account there.
import { useState } from 'react';
import { Modal, ModalActions } from './Modal.tsx';
import { api, type Account } from './api.ts';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';

type Detect = {
  kind: 'bank' | 'card'; institution: string | null; last4: string | null; suggestedName: string; suggestedType: 'asset' | 'liability';
  candidates: { id: string; code: string; name: string; type: string; score: number; reason: string }[];
};
export type StatementStart = { file: File; accountId: string; account?: Account };

const BLOCKS: Record<'asset' | 'liability' | 'revenue' | 'expense', [number, number]> = { asset: [1000, 1999], liability: [2000, 2999], revenue: [4000, 4999], expense: [6000, 6989] };
/** The first free code in the type's usual block, in steps of 10 (the same rule the engine uses for the accounts it proposes). */
export function freeCode(type: keyof typeof BLOCKS, used: Set<string>): string {
  const [lo, hi] = BLOCKS[type];
  for (let n = lo; n <= hi; n += 10) if (!used.has(String(n))) return String(n);
  for (let n = lo; n <= hi; n++) if (!used.has(String(n))) return String(n);
  return `${hi}.${used.size}`;
}

const fileBase64 = (f: File) => new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] ?? ''); r.onerror = () => reject(new Error('Could not read the file')); r.readAsDataURL(f); });
const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

export function useStatementDrop({ enabled, accounts, onAccountsChanged, onStart }: { enabled: boolean; accounts: Account[]; onAccountsChanged?: () => void; onStart: (s: StatementStart) => void }) {
  const can = useCan();
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ file: File; d: Detect } | null>(null);

  const create = async (d: Detect): Promise<Account> => {
    // the codes in use now, not as of the last time this screen loaded: someone may have added one since
    const fresh = await api<Account[]>('GET', '/api/accounts').catch(() => accounts);
    const used = new Set([...accounts, ...fresh].map((a) => a.code));
    const a = await api<Account>('POST', '/api/accounts', { code: freeCode(d.suggestedType, used), name: d.suggestedName, type: d.suggestedType, ...(d.suggestedType === 'asset' ? { cashFlow: 'cash' } : {}) });
    onAccountsChanged?.();
    toast(`Created account ${a.code} ${a.name}.`);
    return a;
  };
  const go = async (file: File, d: Detect, choice: string | 'new') => {
    try {
      if (choice === 'new') { const a = await create(d); onStart({ file, accountId: a.id, account: a }); } else onStart({ file, accountId: choice });
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not create the account', 'err'); }
  };

  const handle = async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    if (files.length > 1) toast('One statement at a time: using the first file.', 'warn');
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    const isOfx = /\.(ofx|qfx)$/i.test(file.name);
    if (!isPdf && !isOfx && !/\.(csv|txt)$/i.test(file.name)) { toast('Drop a CSV, OFX or PDF statement.', 'warn'); return; }
    if (file.size > (isPdf ? 10 : 5) * 1024 * 1024) { toast(`The file is larger than ${isPdf ? 10 : 5} MB. Download a shorter period.`, 'warn'); return; }
    setBusy(file.name);
    try {
      const d = await api<Detect>('POST', '/api/bank/detect', { filename: file.name, ...(isPdf ? { pdfBase64: await fileBase64(file) } : isOfx ? { ofx: await file.text() } : { csv: await file.text() }) });
      if (d.candidates.length === 0) {
        if (!can('accounts.write')) { toast(`There is no ${d.kind === 'card' ? 'card' : 'bank'} account yet and your role cannot create one.`, 'err'); return; }
        await go(file, d, 'new');
      } else if (d.candidates.length === 1) await go(file, d, d.candidates[0]!.id);
      else setAsk({ file, d });
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not read the statement', 'err'); } finally { setBusy(null); }
  };

  const zone = {
    onDragEnter: (e: React.DragEvent) => { if (enabled && hasFiles(e)) { e.preventDefault(); setDragging(true); } },
    onDragOver: (e: React.DragEvent) => { if (enabled && hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
    onDrop: (e: React.DragEvent) => { if (!enabled || !hasFiles(e)) return; e.preventDefault(); setDragging(false); void handle(Array.from(e.dataTransfer.files)); },
    className: 'billdrop' + (dragging ? ' dragging' : ''),
  };
  const overlay = busy ? <div className="billdrop-hint" role="status">Reading {busy}…</div> : dragging ? <div className="billdrop-hint" aria-hidden="true">Drop a bank or card statement here</div> : null;
  const chooser = ask ? <AccountChoice file={ask.file} d={ask.d} canCreate={can('accounts.write')} onClose={() => setAsk(null)} onPick={(c) => { const a = ask; setAsk(null); void go(a.file, a.d, c); }} /> : null;
  return { zone, overlay, chooser, open: (file: File) => void handle([file]) };
}

/** Several accounts could be the one: the best match is marked and chosen to begin with when it clearly leads. */
function AccountChoice({ file, d, canCreate, onClose, onPick }: { file: File; d: Detect; canCreate: boolean; onClose: () => void; onPick: (choice: string | 'new') => void }) {
  const best = d.candidates[0]!.score > 0 && d.candidates[0]!.score > (d.candidates[1]?.score ?? 0) ? d.candidates[0]!.id : '';
  const [choice, setChoice] = useState<string>(best);
  const what = d.kind === 'card' ? 'card' : 'bank account';
  return (
    <Modal title="Which account is this statement for?" onClose={onClose} dismissible={false}>
      <form id="statement-account-form" onSubmit={(e) => { e.preventDefault(); if (choice) onPick(choice); }}>
        <p className="muted" style={{ marginTop: 0 }}>“{file.name}” looks like a statement for a {what}{d.institution ? ` at ${d.institution}` : ''}{d.last4 ? `, number ending ${d.last4}` : ''}. More than one account could be it.</p>
        <div role="radiogroup" aria-label="Account" style={{ display: 'grid', gap: 6 }}>
          {d.candidates.map((c) => (
            <label key={c.id} className="row" style={{ gap: 8, alignItems: 'center', cursor: 'pointer' }}>
              <input type="radio" name="acct" checked={choice === c.id} onChange={() => setChoice(c.id)} />
              <span>{c.code} · {c.name}</span>
              {c.score > 0 && <span className="chip posted">{c.id === best ? 'Best match' : 'Possible match'}{c.reason ? `: ${c.reason}` : ''}</span>}
            </label>
          ))}
          {canCreate && (
            <label className="row" style={{ gap: 8, alignItems: 'center', cursor: 'pointer' }}>
              <input type="radio" name="acct" checked={choice === 'new'} onChange={() => setChoice('new')} />
              <span>None of these: create “{d.suggestedName}”</span>
            </label>
          )}
        </div>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form="statement-account-form" className="btn primary" disabled={!choice}>Continue</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
