// The health screen: "Check my books" in plain language, with what to do about anything that fails, plus a few housekeeping reminders.
import { FitCard } from './FitCard.tsx';
import { useEffect, useState } from 'react';
import { api, type BackupFile, type BookCheck, type CompanyInfo } from './api.ts';
import { Err, fail, useGet, type Go } from './Sales.tsx';

/** What a person should do when a particular check fails. Anything not listed gets the general advice. */
const ADVICE: Record<string, string> = {
  safeguards: 'A built-in protection is missing from this file, which should never happen in normal use. Stop entering data, make a copy of the file, and restore your latest good backup from Company, then Backups.',
  integrity: 'The file itself is damaged. Restore your latest good backup from Company, then Backups.',
  ar_ledger: 'The customer balances and the Accounts Receivable account do not agree. If you posted to receivables by hand before using invoices, that is the cause. Otherwise restore a backup and tell whoever supports you.',
  ap_ledger: 'The vendor balances and the Accounts Payable account do not agree. If you posted to payables by hand before using bills, that is the cause. Otherwise restore a backup and tell whoever supports you.',
  attachments_intact: 'An attached file no longer matches the fingerprint taken when it was added. Restore a backup to recover the original, then attach it again if needed.',
  cash_flow_classes: 'An account has a wrong or missing cash flow class. Open Accounts and set it.',
};
const GENERAL = 'Do not keep entering data until this is understood. Make a backup copy of the file now, then restore your latest good backup from Company, then Backups, or ask whoever supports you.';

export const useHealth = () => {
  const [h, setH] = useState<{ ok: boolean; failing: string[]; total: number } | null>(null);
  useEffect(() => {
    let last = 0;
    const run = () => {
      if (Date.now() - last < 60_000) return;
      last = Date.now();
      api<BookCheck>('GET', '/api/books/check').then((c) => setH({ ok: c.ok, failing: c.checks.filter((x) => !x.ok).map((x) => x.name), total: c.checks.length })).catch(() => {});
    };
    run();
    window.addEventListener('focus', run);
    return () => window.removeEventListener('focus', run);
  }, []);
  return h;
};

export function HealthScreen({ go }: { go: Go }) {
  const [check, setCheck] = useState<BookCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const backups = useGet<BackupFile[]>('/api/company/backups');
  const company = useGet<CompanyInfo>('/api/company');
  const run = async () => {
    setBusy(true); setError(null);
    try { setCheck(await api<BookCheck>('GET', '/api/books/check')); setAt(new Date().toLocaleTimeString()); } catch (e) { fail(e, setError); } finally { setBusy(false); }
  };
  useEffect(() => { void run(); }, []);
  const failed = check?.checks.filter((c) => !c.ok) ?? [];
  const passed = check?.checks.filter((c) => c.ok) ?? [];
  const last = (backups.data ?? [])[0];
  const days = last ? Math.floor((Date.now() - new Date(last.modified).getTime()) / 86_400_000) : null;
  const enc = company.data && company.data.open ? company.data.encrypted : null;
  return (
    <>
      <div className="row"><h1 className="sronly">Health</h1><span className="spacer" /><button type="button" className="btn" data-icon="refresh" disabled={busy} title={busy ? 'Checking…' : 'Check again'} aria-label="Check again" onClick={run}>Check again</button></div>
      <p className="sub">Every time you open the books, and whenever you ask, the program re-proves that the books add up and that its built-in protections are in place.</p>
      <Err msg={error} />
      {check && (
        <div className={'banner ' + (check.ok ? 'ok' : 'err')} role={check.ok ? 'status' : 'alert'}>
          {check.ok ? `All ${check.checks.length} checks passed.` : `${failed.length} of ${check.checks.length} checks found a problem.`} <span className="muted">Checked at {at}.</span>
        </div>
      )}
      {failed.length > 0 && (
        <div className="card">
          <b>What needs attention</b>
          {failed.map((c) => (
            <div className="check" key={c.id}><span className="dot bad" aria-hidden="true">!</span>
              <div><b>{c.name}</b><div>{c.detail}</div><div className="muted" style={{ marginTop: 4 }}>{ADVICE[c.id] ?? GENERAL}</div></div></div>
          ))}
          <div className="row" style={{ marginTop: 10 }}><button className="btn" onClick={() => go('company')}>Go to Company and Backups</button></div>
        </div>
      )}
      <div className="card">
        <b>Housekeeping</b>
        <div className="check"><span className={'dot ' + (days !== null && days <= 30 ? 'ok' : 'bad')} aria-hidden="true">{days !== null && days <= 30 ? '✓' : '!'}</span>
          <div>Backups<div className="muted">{last ? (days === 0 ? 'The latest backup was made today.' : `The latest backup is ${days} day${days === 1 ? '' : 's'} old.`) : 'No backup has been made yet.'}{days === null || days > 30 ? ' Make one from Company, then Back up now.' : ''}</div></div></div>
        <div className="check"><span className={'dot ' + (enc ? 'ok' : 'warn')} aria-hidden="true">{enc ? '✓' : '–'}</span>
          <div>Protection of the file<div className="muted">{enc === null ? 'Unknown.' : enc ? 'The file is encrypted with a password.' : 'The file is not encrypted. Anyone who can copy it can read it. You can add a password under Company.'}</div></div></div>
      </div>
      {passed.length > 0 && (
        <FitCard>
          <b>Passed ({passed.length})</b>
          <div className="scrolltable" style={{ border: 0 }}>
            {passed.map((c) => (
              <div className="check" key={c.id}><span className="dot ok" aria-hidden="true">✓</span><div>{c.name}<div className="muted">{c.detail}</div></div></div>
            ))}
          </div>
        </FitCard>
      )}
    </>
  );
}
