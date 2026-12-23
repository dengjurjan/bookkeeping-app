// Dropping a bank or card statement on the Bank screen: the engine says what it is (bank or card, which bank, which account), then
//  - no account of that kind exists: one is created, named so that the next statement finds it again
//  - one account fits: the statement goes to it
//  - several fit: the person chooses, with the best match marked
// and the import wizard starts with the file and the account already chosen. The person can still change the account there.
import { useState } from 'react';
import { Modal, ModalActions } from './Modal.tsx';
import { Combobox } from './Combobox.tsx';
import { api, type Account } from './api.ts';
import { toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';

type Detect = {
  kind: 'bank' | 'card'; institution: string | null; last4: string | null; suggestedName: string; suggestedType: 'asset' | 'liability';
  candidates: { id: string; code: string; name: string; type: string; score: number; reason: string }[];
  /** every other bank, cash, card or liability account: the statement may have been read as the wrong kind */
  others?: { id: string; code: string; name: string; type: string }[];
};
export type StatementStart = { file: File; accountId: string; account?: Account };

const BLOCKS: Record<'asset' | 'liability' | 'equity' | 'revenue' | 'expense', [number, number]> = { asset: [1000, 1999], liability: [2000, 2999], equity: [3000, 3999], revenue: [4000, 4999], expense: [6000, 6989] };
/** The first free code in the type's usual block, in steps of 10 (the same rule the engine uses for the accounts it proposes). The block follows the
 *  width of the chart's codes: in a chart of 8-digit codes the asset block is 10000000 to 19999999. */
function blockOf(type: keyof typeof BLOCKS, used: Set<string>): [number, number] {
  let w = 4;
  for (const c of used) if (/^[0-9]+$/.test(c) && c.length <= 9 && c.length > w) w = c.length;
  const k = 10 ** (w - 4);
  return [BLOCKS[type][0] * k, (BLOCKS[type][1] + 1) * k - 1];
}
export function freeCode(type: keyof typeof BLOCKS, used: Set<string>): string {
  const [lo, hi] = blockOf(type, used);
  for (let n = lo; n <= hi; n += 10) if (!used.has(String(n))) return String(n);
  for (let n = lo; n <= hi; n++) if (!used.has(String(n))) return String(n);
  return `${hi}.${used.size}`;
}

/** The account type a code's block stands for (1 assets, 2 liabilities, 3 equity, 4 revenue, 5 to 9 expenses), or null for a code too short to tell. */
export function typeForCode(code: string): 'asset' | 'liability' | 'equity' | 'revenue' | 'expense' | null {
  if (!/^\d{4,}$/.test(code)) return null;
  return ({ '1': 'asset', '2': 'liability', '3': 'equity', '4': 'revenue' } as const)[code[0] as '1'] ?? (code[0] === '0' ? null : 'expense');
}
export type KnownAccount = { code: string; name: string; type: string };
/**
 * The code to offer for an account being named. Names read "Family - Entity" (Fuel - QT, Shopping - Target): a new account goes right after the others of its
 * family (the next free code after the highest, within the same ten, or thousand in a chart of 8-digit codes), so the family stays together. A new family gets
 * the next free step of 10 (a free thousand, in 8-digit charts) in the block of the account's type. With no type chosen yet, an existing family still shows where it belongs; otherwise there is nothing to offer (null).
 */
export function suggestCode(name: string, type: string, known: KnownAccount[]): string | null {
  const familyOf = (n: string) => { const m = /^(.+?)\s*[-\u2013\u2014]\s+/.exec(n.trim() + ' '); return m ? m[1]!.trim().replace(/\s+/g, ' ').toLowerCase() : ''; };
  const family = /[-\u2013\u2014]/.test(name) ? familyOf(name) : '';
  const used = new Set(known.map((a) => a.code));
  const kin = family ? known.filter((a) => /^\d+$/.test(a.code) && familyOf(a.name) === family && (!type || a.type === type)) : [];
  const kind = (type || kin[0]?.type || '') as keyof typeof BLOCKS;
  // In a chart of 8-digit codes (####-####) a family owns a block of a thousand: Shopping at 6000-2001 to 6000-2999, the next family from 6000-3001.
  const wide = [...used].some((c) => /^\d{8,9}$/.test(c));
  const top = kin.length > 0 ? Math.max(...kin.map((a) => Number(a.code))) : 0;
  if (kin.length > 0 && wide) {
    // the family's home is the thousand most of its accounts are in (the lowest on a tie), so one stray account elsewhere does not move it
    const count = new Map<number, number>();
    for (const a of kin) { const b = Math.floor(Number(a.code) / 1000); count.set(b, (count.get(b) ?? 0) + 1); }
    const home = [...count.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0]![0];
    const homeTop = Math.max(...kin.map((a) => Number(a.code)).filter((n) => Math.floor(n / 1000) === home));
    for (let n = homeTop + 1; Math.floor(n / 1000) === home; n++) if (!used.has(String(n))) return String(n);
    for (let n = home * 1000 + 1; n < homeTop; n++) if (!used.has(String(n))) return String(n);
  }
  if (kin.length > 0 && !wide) {
    const same = 10; // the family's own stretch: its thousand, or (short codes) its ten
    for (let n = top + 1; Math.floor(n / same) === Math.floor(top / same); n++) if (!used.has(String(n))) return String(n);
    // that stretch is full: carry on after it, not back at the start of the block
    if (kind in BLOCKS) for (let n = (Math.floor(top / 10) + 1) * 10, hi = blockOf(kind, used)[1]; n <= hi; n += 10) if (!used.has(String(n))) return String(n);
  }
  if (wide && kind in BLOCKS) {
    // a new family takes the first thousand of the type's range (after the first, which is left for the plain numbered accounts) that nothing uses yet, and starts at its 001
    const [lo, hi] = blockOf(kind, used);
    const nums = [...used].filter((c) => /^\d+$/.test(c)).map(Number);
    for (let b = kin.length > 0 ? (Math.floor(top / 1000) + 1) * 1000 : lo + 1000; b <= hi; b += 1000) if (!nums.some((n) => n >= b && n < b + 1000)) return String(b + 1);
  }
  return kind in BLOCKS ? freeCode(kind, used) : null;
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
  const assets = (d.others ?? []).filter((c) => c.type === 'asset');
  const liabs = (d.others ?? []).filter((c) => c.type === 'liability');
  const picked = d.candidates.find((c) => c.id === choice);
  return (
    <Modal title="Which account is this statement for?" onClose={onClose} dismissible={false}>
      <form id="statement-account-form" onSubmit={(e) => { e.preventDefault(); if (choice) onPick(choice); }}>
        <p className="muted" style={{ marginTop: 0 }}>“{file.name}” looks like a statement for a {what}{d.institution ? ` at ${d.institution}` : ''}{d.last4 ? `, number ending ${d.last4}` : ''}. More than one account could be it.</p>
        <Combobox value={choice} onChange={(v) => setChoice(v)} ariaLabel="Account" width={420}>
          <option value="" disabled>Choose an account…</option>
          {d.candidates.length > 0 && <optgroup label={`Likely ${d.kind === 'card' ? 'cards' : 'bank accounts'}`}>
            {d.candidates.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}{c.score > 0 ? ` (${c.id === best ? 'best match' : 'possible match'})` : ''}</option>)}
          </optgroup>}
          {assets.length > 0 && <optgroup label="Bank, cash and other assets">{assets.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</optgroup>}
          {liabs.length > 0 && <optgroup label="Credit cards and other liabilities">{liabs.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</optgroup>}
          {canCreate && <optgroup label="Not listed"><option value="new">Create “{d.suggestedName}”</option></optgroup>}
        </Combobox>
        {picked && picked.score > 0 && picked.reason && <p className="muted" style={{ margin: '8px 0 0' }}>{picked.id === best ? 'Best match' : 'Possible match'}: {picked.reason}</p>}
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form="statement-account-form" className="btn primary" disabled={!choice}>Continue</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
