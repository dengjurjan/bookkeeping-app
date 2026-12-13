import { useRef, useState } from 'react';
import { api } from './api.ts';

export type DropResult = {
  filename: string; status: 'created' | 'duplicate' | 'failed'; billId: string | null; billLabel: string | null;
  vendorName: string | null; vendorCreated: boolean; accountCreated?: boolean; total: string | null; warnings: string[]; message: string | null;
};
type Busy = { name: string; stage: string; n: number; total: number };

const MAX = 10 * 1024 * 1024;
const toBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
  r.onerror = () => reject(new Error('Could not read the file'));
  r.readAsDataURL(file);
});

/**
 * Dropping vendor bills (PDF, PNG or JPEG) on the page, or choosing them with a button. Each file is read on this computer; the engine
 * finds or makes the vendor, makes a draft bill (never posted) and attaches the file. A single clean result opens the draft; anything
 * else is listed, with what to check, so the person sees it before a draft is trusted.
 */
export function useBillDrop({ enabled, onOpen, onChanged, onAccountsChanged, fmt }: { enabled: boolean; onOpen: (billId: string) => void; onChanged: () => void; onAccountsChanged?: () => void; fmt: (v: string) => string }) {
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [results, setResults] = useState<DropResult[]>([]);
  const input = useRef<HTMLInputElement>(null);

  const one = async (f: File, set: (stage: string) => void): Promise<DropResult> => {
    const fail = (message: string): DropResult => ({ filename: f.name, status: 'failed', billId: null, billLabel: null, vendorName: null, vendorCreated: false, accountCreated: false, total: null, warnings: [], message });
    if (!/\.(pdf|png|jpe?g|heic)$/i.test(f.name)) return fail('Only PDF, PNG, JPEG and HEIC files can be read.');
    if (f.size > MAX) return fail('This file is larger than 10 MB.');
    try {
      const { jobId } = await api<{ jobId: string }>('POST', '/api/bills/scan/start', { filename: f.name, fileBase64: await toBase64(f) });
      for (;;) {
        const p = await api<{ stage: string; done: boolean; result: DropResult | null }>('GET', `/api/bills/scan/${jobId}`);
        if (p.done && p.result) return p.result;
        set(p.stage);
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch (e) { return fail(e instanceof Error ? e.message : 'The bill could not be read.'); }
  };

  const run = async (files: File[]) => {
    if (!enabled || files.length === 0 || busy) return;
    setResults([]);
    const out: DropResult[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      setBusy({ name: f.name, stage: 'Starting', n: i + 1, total: files.length });
      out.push(await one(f, (stage) => setBusy({ name: f.name, stage, n: i + 1, total: files.length })));
    }
    setBusy(null);
    onChanged();
    if (out.some((r) => r.accountCreated)) onAccountsChanged?.(); // so the draft's account picker knows the account that was made
    const only = out[0];
    if (out.length === 1 && only && only.status === 'created' && only.billId && only.warnings.length === 0) onOpen(only.billId);
    else setResults(out);
  };

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const zone = {
    onDragEnter: (e: React.DragEvent) => { if (enabled && hasFiles(e)) { e.preventDefault(); setDragging(true); } },
    onDragOver: (e: React.DragEvent) => { if (enabled && hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
    onDrop: (e: React.DragEvent) => { if (!enabled || !hasFiles(e)) return; e.preventDefault(); setDragging(false); void run(Array.from(e.dataTransfer.files)); },
    className: 'billdrop' + (dragging ? ' dragging' : ''),
  };

  const button = enabled ? (
    <>
      <input ref={input} type="file" multiple accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" style={{ display: 'none' }}
        onChange={(e) => { const f = Array.from(e.target.files ?? []); e.target.value = ''; void run(f); }} />
      <button type="button" className="btn" data-icon="attach" disabled={!!busy} title="Add a bill from a file (or drop bill files anywhere on this page)" aria-label="Add a bill from a file" onClick={() => input.current?.click()}>Add from file…</button>
    </>
  ) : null;

  const overlay = dragging ? <div className="billdrop-hint" aria-hidden="true">Drop bills here to read them</div> : null;

  const panel = busy ? (
    <div className="card" role="status" aria-live="polite" style={{ marginBottom: 12 }}>
      <div className="row"><b>Reading {busy.name}</b><span className="muted">{busy.stage}{busy.total > 1 ? ` · file ${busy.n} of ${busy.total}` : ''}</span></div>
      <progress style={{ width: '100%', marginTop: 8 }} aria-label="Reading the bill" />
    </div>
  ) : results.length > 0 ? (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row"><b>{results.length === 1 ? 'Bill read' : `${results.length} files read`}</b><span className="muted">Drafts only: nothing is posted. Check each one before you post it.</span><span className="spacer" />
        <button className="btn cancel" onClick={() => setResults([])}>Dismiss</button></div>
      <table style={{ marginTop: 6 }}><tbody>
        {results.map((r, i) => (
          <tr key={i}>
            <td style={{ whiteSpace: 'nowrap', verticalAlign: 'top' }}><span className={'chip ' + (r.status === 'created' ? 'posted' : r.status === 'duplicate' ? 'draft' : 'rev')}>{r.status === 'created' ? 'draft made' : r.status === 'duplicate' ? 'already there' : 'not made'}</span></td>
            <td style={{ verticalAlign: 'top' }}>
              <div><b>{r.filename}</b>{r.vendorName && <span className="muted"> · {r.vendorName}{r.vendorCreated ? ' (new vendor)' : ''}</span>}{r.total && <span className="muted"> · {fmt(r.total)}</span>}</div>
              {r.message && <div className="muted">{r.message}</div>}
              {r.warnings.map((w, k) => <div key={k} className="muted">• {w}</div>)}
            </td>
            <td className="num" style={{ verticalAlign: 'top' }}>{r.billId && <button className="btn" onClick={() => onOpen(r.billId!)}>{r.status === 'created' ? 'Open draft' : 'Open bill'}</button>}</td>
          </tr>))}
      </tbody></table>
    </div>
  ) : null;

  return { zone, button, panel, overlay };
}
