// KP-12: the person's matching rules for bank lines. A rule only SUGGESTS an account when lines are proposed; nothing is made or posted by it.
// The order is the order they are tried in: the first rule that fires wins, and the proposal says which one it was. All the checking is the engine's
// (and the database's); the form only says plainly what it will refuse.
import { useState } from 'react';
import { api, type Account, type BankRule } from './api.ts';
import { Modal, ModalActions } from './Modal.tsx';
import { Combobox } from './Combobox.tsx';
import { FitCard } from './FitCard.tsx';
import { Field, issueAt } from './Field.tsx';
import { Err, fail, useGet, type Fmt } from './Sales.tsx';
import { useCan } from './Auth.tsx';
import { useExtraCrumbs } from './Crumbs.tsx';
import { DataTable, useDataTable, type Column } from './DataTable.tsx';
import { confirmBox } from './Confirm';
import { toast } from './Toast.tsx';
import type { Issue } from './api.ts';

const KIND: Record<BankRule['matchKind'], string> = { contains: 'contains', starts_with: 'starts with', equals: 'is exactly' };
const DIRECTION: Record<BankRule['direction'], string> = { any: 'Money in or out', in: 'Money in only', out: 'Money out only' };

/** What the rule says, in a sentence. */
function sentence(r: BankRule, fmt: Fmt): string {
  const parts = [`the description ${KIND[r.matchKind]} “${r.text}”`];
  if (r.direction !== 'any') parts.push(r.direction === 'in' ? 'money came in' : 'money went out');
  if (r.minAmount !== null && r.maxAmount !== null) parts.push(`the amount is ${fmt(r.minAmount)} to ${fmt(r.maxAmount)}`);
  else if (r.minAmount !== null) parts.push(`the amount is at least ${fmt(r.minAmount)}`);
  else if (r.maxAmount !== null) parts.push(`the amount is at most ${fmt(r.maxAmount)}`);
  if (r.bankAccount) parts.push(`on ${r.bankAccount}`);
  return `When ${parts.join(' and ')}`;
}

export function BankRules({ fmt, accounts, onBack }: { fmt: Fmt; accounts: Account[]; onBack: () => void }) {
  const can = useCan()('bank.write');
  const rules = useGet<BankRule[]>('/api/bank/rules');
  const [editing, setEditing] = useState<BankRule | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useExtraCrumbs(['Matching rules'], onBack);
  const list = rules.data ?? [];
  const move = async (r: BankRule, by: -1 | 1) => {
    const ids = list.map((x) => x.id);
    const at = ids.indexOf(r.id);
    const to = at + by;
    if (to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to]!, ids[at]!];
    try { await api('PUT', '/api/bank/rules/order', { ids }); rules.reload(); } catch (e) { fail(e, setError); }
  };
  const remove = async (r: BankRule) => {
    if (!await confirmBox(`Delete the rule “${r.name}”? Lines already decided are not changed.`, { label: 'Delete', danger: true })) return;
    try { await api('DELETE', `/api/bank/rules/${r.id}`); toast('Rule deleted.'); rules.reload(); } catch (e) { fail(e, setError); }
  };
  const toggle = async (r: BankRule) => {
    try {
      await api('PUT', `/api/bank/rules/${r.id}`, { name: r.name, matchKind: r.matchKind, text: r.text, direction: r.direction, minAmount: r.minAmount, maxAmount: r.maxAmount, bankAccountId: r.bankAccountId, accountId: r.accountId, active: !r.active });
      rules.reload();
    } catch (e) { fail(e, setError); }
  };
  // The order is the order the rules are tried in, so this list is not sortable: Up and Down are how it changes.
  const ruleColumns: Column<BankRule>[] = [
    { key: 'position', header: '#', align: 'right', cell: (r) => r.position },
    { key: 'rule', header: 'Rule', cell: (r) => <><b>{r.name}</b><div className="muted">{sentence(r, fmt)}</div></> },
    { key: 'account', header: 'Suggests', style: { whiteSpace: 'nowrap' }, cell: (r) => r.account },
    { key: 'status', header: 'Status', cell: (r) => <>{r.problem ? <span className="chip rev" title={r.problem}>Cannot suggest</span> : r.active ? <span className="chip posted">On</span> : <span className="chip draft">Off</span>}{r.problem && <div className="muted">{r.problem}</div>}</> },
    { key: 'actions', align: 'right', style: { whiteSpace: 'nowrap' }, cell: (r) => { const i = list.indexOf(r); return (<div style={{ display: 'inline-flex', gap: 6 }}>
      <button className="btn" aria-label={`Move ${r.name} up`} disabled={!can || i === 0} onClick={() => void move(r, -1)}>Up</button>
      <button className="btn" aria-label={`Move ${r.name} down`} disabled={!can || i === list.length - 1} onClick={() => void move(r, 1)}>Down</button>
      <button className="btn" aria-label={`Turn ${r.name} ${r.active ? 'off' : 'on'}`} disabled={!can} onClick={() => void toggle(r)}>{r.active ? 'Turn off' : 'Turn on'}</button>
      <button className="btn" aria-label={`Edit ${r.name}`} disabled={!can} onClick={() => setEditing(r)}>Edit</button>
      <button data-icon="trash" className="btn" aria-label={`Delete ${r.name}`} disabled={!can} onClick={() => void remove(r)}>Delete</button>
    </div>); } },
  ];
  const ruleTable = useDataTable(list, ruleColumns);
  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', gap: 12, marginTop: 12, marginBottom: 12 }}>
        <div><button data-icon="back" title="Back" aria-label="Back" className="btn" onClick={onBack}>← Back</button></div>
        <span /><h1 className="sronly">Matching rules</h1>
        <div style={{ textAlign: 'right' }}><button className="btn primary" disabled={!can} title={can ? '' : 'Your role cannot change matching rules'} onClick={() => setEditing('new')}>New rule</button></div>
      </div>
      <FitCard>
        <p className="muted" style={{ marginTop: 0 }}>A rule suggests an account for a waiting line, by plain words in its description. The rules are tried from the top and the first one that fits wins. A rule only suggests: you still look at every suggestion, and what is made is a <b>draft</b> entry, never a posted one.</p>
        <Err msg={error ?? rules.error} />
        {!rules.data ? <p className="muted">Loading…</p> : list.length === 0 ? <p className="muted">No rules yet. Add one for a shop or payer you see often.</p> :
          <DataTable table={ruleTable} rowKey={(r) => r.id} />}
      </FitCard>
      {editing && <RuleModal rule={editing === 'new' ? null : editing} accounts={accounts} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); rules.reload(); }} />}
    </div>
  );
}

function RuleModal({ rule, accounts, onClose, onSaved }: { rule: BankRule | null; accounts: Account[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(rule?.name ?? '');
  const [kind, setKind] = useState<BankRule['matchKind']>(rule?.matchKind ?? 'contains');
  const [text, setText] = useState(rule?.text ?? '');
  const [direction, setDirection] = useState<BankRule['direction']>(rule?.direction ?? 'any');
  const [min, setMin] = useState(rule?.minAmount ?? '');
  const [max, setMax] = useState(rule?.maxAmount ?? '');
  const [bankId, setBankId] = useState(rule?.bankAccountId ?? '');
  const [accountId, setAccountId] = useState(rule?.accountId ?? '');
  const [active, setActive] = useState(rule?.active ?? true);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const targets = accounts.filter((a) => !a.archived && !a.isControl);
  const banks = accounts.filter((a) => (a.type === 'asset' || a.type === 'liability') && !a.archived && !a.isControl);
  const save = async () => {
    setBusy(true); setError(null); setIssues([]);
    try {
      const body = { name, matchKind: kind, text, direction, minAmount: min.trim() || null, maxAmount: max.trim() || null, bankAccountId: bankId || null, accountId, active };
      if (rule) await api('PUT', `/api/bank/rules/${rule.id}`, body); else await api('POST', '/api/bank/rules', body);
      toast(rule ? 'Rule saved.' : 'Rule added.');
      onSaved();
    } catch (e) { fail(e, setError, setIssues); } finally { setBusy(false); }
  };
  return (
    <Modal title={rule ? 'Edit matching rule' : 'New matching rule'} onClose={onClose} dismissible={false}>
      <p className="sub" style={{ marginTop: 0 }}>The rule suggests an account. It never posts anything, and what you decide for each line is still up to you.</p>
      <Err msg={error} />
      <form id="bank-rule-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="f" htmlFor="rule-name">Name</label>
        <Field bare error={issueAt(issues, 'name')}><input id="rule-name" autoFocus value={name} maxLength={80} placeholder="For example: Fuel stops" onChange={(e) => setName(e.target.value)} style={{ width: '100%' }} /></Field>
        <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', marginTop: 8 }}>
          <div><label className="f">When the description</label>
            <Combobox ariaLabel="Match kind" value={kind} onChange={(v) => setKind(v as BankRule['matchKind'])} options={[{ value: 'contains', label: 'contains' }, { value: 'starts_with', label: 'starts with' }, { value: 'equals', label: 'is exactly' }]} /></div>
          <div style={{ flex: 1, minWidth: 0 }}><label className="f" htmlFor="rule-text">Text</label>
            <Field bare error={issueAt(issues, 'text')}><input id="rule-text" value={text} maxLength={100} placeholder="Letters, numbers, anything: it is read as plain text" onChange={(e) => setText(e.target.value)} style={{ width: '100%' }} /></Field></div>
        </div>
        <p className="muted" style={{ margin: '4px 0 8px' }}>Capital letters do not matter. Symbols such as * or ( ) are just symbols here, not patterns.</p>
        <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
          <div><label className="f">Direction</label>
            <Combobox ariaLabel="Direction" value={direction} onChange={(v) => setDirection(v as BankRule['direction'])} options={(Object.keys(DIRECTION) as BankRule['direction'][]).map((d) => ({ value: d, label: DIRECTION[d] }))} /></div>
          <div style={{ width: 120 }}><label className="f" htmlFor="rule-min">Smallest amount</label>
            <Field bare error={issueAt(issues, 'minAmount')}><input id="rule-min" value={min} inputMode="decimal" placeholder="Any" onChange={(e) => setMin(e.target.value)} style={{ width: '100%' }} /></Field></div>
          <div style={{ width: 120 }}><label className="f" htmlFor="rule-max">Largest amount</label>
            <Field bare error={issueAt(issues, 'maxAmount')}><input id="rule-max" value={max} inputMode="decimal" placeholder="Any" onChange={(e) => setMax(e.target.value)} style={{ width: '100%' }} /></Field></div>
        </div>
        <div style={{ marginTop: 8 }}><label className="f">Only for the bank account</label>
          <Field bare error={issueAt(issues, 'bankAccountId')}><Combobox ariaLabel="Bank account" value={bankId} onChange={setBankId} options={[{ value: '', label: 'Every bank account' }, ...banks.map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }))]} /></Field></div>
        <div style={{ marginTop: 8 }}><label className="f">Suggest this account</label>
          <Field bare error={issueAt(issues, 'accountId')}><Combobox ariaLabel="Account to suggest" value={accountId} onChange={setAccountId} placeholder="Choose an account" options={targets.map((a) => ({ value: a.id, label: `${a.code} ${a.name}`, hint: a.type }))} /></Field></div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> The rule is on</label>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form="bank-rule-form" className="btn primary" disabled={busy || !name.trim() || text.trim().length < 2 || !accountId}>{busy ? 'Saving…' : rule ? 'Save rule' : 'Add rule'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
