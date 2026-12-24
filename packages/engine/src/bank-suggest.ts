// Proposing what to do with the lines of a statement (M10a, after the lines exist): which account an entry should be posted against, or whether a
// line is already a payment in the books. Nothing here touches the database or decides anything: it reads what it is given (the waiting
// lines, the chart of accounts, what the person decided before) and returns proposals with the reason for each. The person reviews them,
// and only then does bank.ts create anything, through the same functions a click uses.
//
// What a proposal is built from, strongest first:
//   1. a payment or bill payment already in the books with the same account, amount and a nearby date (a match, never an entry)
//   1b. the person's own matching rules (KP-12): plain "contains", "starts with" or "is exactly" on the description, optionally narrowed by
//      direction, size and bank account, tried in the order the person put them in; the first that fires wins and the proposal says which. A rule
//      only ever suggests an account: no regular expression is ever built from what a person typed, and nothing is posted by a rule
//   2. what the person decided for the same merchant before (their own drafted lines)
//   3. a transfer between their own accounts, recognised by digits in the description ("ending in 4433") that appear in an account's name or code
//   4. a plain-words category (fuel, meals, software, ...) found in the description, mapped to an existing account whose name fits,
//      or to a NEW account proposed with that name when none fits
//   5. otherwise a NEW "Uncategorized" account, so nothing is left without a proposal and nothing is guessed silently
// There is no learning from outside the books and no network: the same file in the same books always gets the same proposals.

export type AcctRef = { id: string; code: string; name: string; type: string; archived: boolean; control: boolean };
export type WaitingLine = { id: string; date: string; description: string; amount: bigint; accountId: string };
export type History = { description: string; accountId: string; /** money came in (true) or went out (false): the same shop is a purchase one way and a refund the other */ inbound: boolean };
/** A posted entry that already moves this line's amount between two of the person's own accounts, near this line's date: the same transfer seen from the other statement. */
export type Twin = {
  number: number | null; date: string; between: string; entryId: string;
  /** the entry moves THIS line's account by exactly this line's amount, so the line can simply be that entry */
  same: boolean; otherAccountId: string;
};
export type Candidate = { kind: 'payment' | 'bill_payment'; id: string; number: number | null; party: string };

/** A person-defined rule, as the engine hands it over: already in the person's order, amounts as the books store them (millionths, a size). */
export type SuggestRule = {
  id: string; name: string; matchKind: 'contains' | 'starts_with' | 'equals'; text: string; direction: 'any' | 'in' | 'out';
  minAmount: bigint | null; maxAmount: bigint | null; bankAccountId: string | null; accountId: string;
};
const KIND_WORDS = { contains: 'contains', starts_with: 'starts with', equals: 'is exactly' } as const;
/** What descriptions and rule texts are compared as: one letter case, one kind of space. Never a pattern. */
export const normalizeForRule = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
/** Whether a rule fires for a line. Plain string comparison only (includes, startsWith, ===): nothing typed by a person is ever run as a pattern. */
export function ruleFires(r: SuggestRule, l: { description: string; amount: bigint; accountId: string }, normalizedDescription?: string): boolean {
  if (r.bankAccountId && r.bankAccountId !== l.accountId) return false;
  if (r.direction === 'in' && l.amount <= 0n) return false;
  if (r.direction === 'out' && l.amount >= 0n) return false;
  const size = l.amount < 0n ? -l.amount : l.amount;
  if (r.minAmount !== null && size < r.minAmount) return false;
  if (r.maxAmount !== null && size > r.maxAmount) return false;
  const d = normalizedDescription ?? normalizeForRule(l.description);
  const t = normalizeForRule(r.text);
  if (!t) return false;
  return r.matchKind === 'equals' ? d === t : r.matchKind === 'starts_with' ? d.startsWith(t) : d.includes(t);
}

export type Confidence = 'high' | 'medium' | 'low';
export type NewAccountProposal = { key: string; code: string; name: string; type: 'expense' | 'revenue' | 'asset' | 'liability'; lines: number };
export type Proposal = {
  lineId: string;
  action: 'match' | 'entry' | 'link';
  match: Candidate | null;
  /** 'link': the money is entered already (or is being entered from another line here), so nothing new is made */
  linkEntryId?: string;
  linkLineId?: string;
  /** looks like money that is in the books already but cannot be linked: left for the person, not made by default */
  duplicate?: boolean;
  accountId: string | null;
  newAccountKey: string | null;
  reason: string;
  confidence: Confidence;
  /** the person's rule that placed it, if one did */
  rule: { id: string; name: string } | null;
  /** who proposed it: the plain rules, or Apple's on-device model for a line the rules could not place */
  source: 'rules' | 'apple';
};

type Kind = 'expense' | 'income';
type Category = {
  label: string; kind: Kind; words: RegExp; names: string[];
  /** what the same words mean when the money goes the other way: payroll arriving is income, not a negative wage expense */
  whenIn?: { label: string; kind: Kind; names: string[] };
  whenOut?: { label: string; kind: Kind; names: string[] };
};

/** Plain-words categories. Deliberately short and general: a business that needs more says so by naming its accounts, and history takes over. */
export const CATEGORIES: Category[] = [
  { label: 'Fuel', kind: 'expense', words: /\b(fuel|gas station|shell|exxon|mobil|speedway|chevron|marathon|sunoco|citgo|wawa|sheetz|kwik trip|casey'?s|circle k|united dairy|bp)\b/i, names: ['fuel', 'gas', 'auto', 'vehicle'] },
  { label: 'Meals and entertainment', kind: 'expense', words: /\b(restaurant|cafe|coffee|pizza|grill|diner|bistro|bakery|chipotle|mcdonald'?s|starbucks|subway|burger|taco|wendy'?s|doordash|ubereats|uber eats|grubhub|topgolf|bar & grill|brew)\b/i, names: ['meal', 'restaurant', 'entertainment', 'food'] },
  { label: 'Supplies', kind: 'expense', words: /\b(kroger|walmart|target|costco|aldi|safeway|publix|meijer|home depot|lowe'?s|staples|office depot|supplies)\b/i, names: ['suppl', 'office', 'grocer'] },
  { label: 'Software and subscriptions', kind: 'expense', words: /\b(godaddy|namecheap|google \*?(workspace|cloud|gsuite)|microsoft|adobe|dropbox|zoom|slack|github|aws|amazon web|openai|anthropic|apple\.com\/bill|icloud|netflix|spotify|subscription)\b/i, names: ['software', 'subscription', 'web', 'hosting', 'technology', 'computer'] },
  { label: 'Telephone and internet', kind: 'expense', words: /\b(verizon|at&t|att\*|t-mobile|comcast|xfinity|spectrum|cricket|internet|wireless|cellular)\b/i, names: ['phone', 'telephone', 'internet', 'communication'] },
  { label: 'Utilities', kind: 'expense', words: /\b(electric|duke energy|water works|sewer|utility|utilities|energy|waste management)\b/i, names: ['utilit'] },
  { label: 'Insurance', kind: 'expense', words: /\b(insurance|geico|state farm|progressive|allstate|liberty mutual)\b/i, names: ['insurance'] },
  { label: 'Bank charges', kind: 'expense', words: /\b(service charge|monthly fee|maintenance fee|overdraft|nsf fee|wire fee|bank fee|annual fee)\b/i, names: ['bank charge', 'bank fee', 'bank service', 'fees', 'charges'] },
  { label: 'Rent', kind: 'expense', words: /\b(rent|lease)\b/i, names: ['rent', 'lease'] },
  { label: 'Advertising', kind: 'expense', words: /\b(google ads|facebook ads|meta ads|advertis|mailchimp)\b/i, names: ['advertis', 'marketing'] },
  { label: 'Travel', kind: 'expense', words: /\b(airline|airlines|delta air|united air|southwest|hotel|marriott|hilton|airbnb|uber|lyft|parking|amtrak)\b/i, names: ['travel'] },
  { label: 'Wages', kind: 'expense', words: /\b(payroll|salary|salaries|gusto|adp)\b/i, names: ['wage', 'salar', 'payroll'], whenIn: { label: 'Wages income', kind: 'income', names: ['wage', 'salar', 'payroll'] } },
  { label: 'Interest income', kind: 'income', words: /\b(interest|dividend)\b/i, names: ['interest', 'dividend'], whenOut: { label: 'Interest expense', kind: 'expense', names: ['interest'] } },
];

const NOISE = new Set(['the', 'and', 'purchase', 'pos', 'debit', 'card', 'payment', 'recurring', 'recur', 'ach', 'online', 'usa', 'inc', 'llc', 'com', 'www', 'tst', 'sq', 'sale']);

/** The part of a description that names who was paid, without store numbers, dates, addresses or reference codes: the same shop gives the same key. */
export function merchantKey(description: string): string {
  const words = description.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !NOISE.has(w));
  return words.slice(0, 2).join(' ');
}

import { scaleStart, widthOfCodes } from './codes.ts';

const BLOCKS: Record<NewAccountProposal['type'], [number, number]> = { asset: [1000, 1999], liability: [2000, 2999], revenue: [4000, 4999], expense: [6000, 6989] };

/** A draft has no number yet. */
const entryName = (n: number | null) => (n === null ? 'a draft entry' : `entry #${n}`);

/** The first free code in the type's usual block, in steps of 10 so there is room between accounts. Numbers already used by the books or by this batch are skipped.
 *  The block follows the chart's width: in a chart of 8-digit codes the asset block is 10000000 to 19999999. */
export function nextCode(type: NewAccountProposal['type'], used: Set<string>): string {
  const w = widthOfCodes(used);
  const [lo, hi] = BLOCKS[type].map((n, i) => (i === 0 ? scaleStart(n, w) : scaleStart(n + 1, w) - 1)) as [number, number];
  for (let n = lo; n <= hi; n += 10) if (!used.has(String(n))) return String(n);
  for (let n = lo; n <= hi; n++) if (!used.has(String(n))) return String(n);
  return `${hi}.${used.size}`; // a block that is completely full: still unique, and the person can rename it
}

export type SuggestInput = {
  lines: WaitingLine[];
  accounts: AcctRef[];
  /** each waiting line's exact matches among posted payments (already computed by the engine) */
  matches: Map<string, Candidate[]>;
  history: History[];
  /** the person's matching rules, in their order (first that fires wins) */
  rules?: SuggestRule[];
  /** answers from the on-device model for lines the rules could not place (already checked by ai-suggest) */
  ai?: Map<string, { accountId: string; why: string }>;
  /** lines whose transfer is already in the books as an entry (made from another statement), by line id */
  twins?: Map<string, Twin>;
};

export function suggest(input: SuggestInput): { proposals: Proposal[]; newAccounts: NewAccountProposal[]; /** lines nothing recognised: the ones worth asking the model about */ unplaced: string[] } {
  const { lines, accounts, matches } = input;
  const usable = accounts.filter((a) => !a.archived && !a.control);
  const usedCodes = new Set(accounts.map((a) => a.code));
  const newAccounts = new Map<string, NewAccountProposal>();
  const unplaced: string[] = [];

  // what was decided before, by merchant: account -> how many times
  const learned = new Map<string, Map<string, number>>();
  for (const h of input.history) {
    const k = merchantKey(h.description) + (h.inbound ? ' +' : ' -');
    if (!merchantKey(h.description)) continue;
    const m = learned.get(k) ?? new Map<string, number>();
    m.set(h.accountId, (m.get(h.accountId) ?? 0) + 1);
    learned.set(k, m);
  }

  const lower = (s: string) => s.toLowerCase();
  const typeOk = (a: AcctRef, kind: Kind) => (kind === 'expense' ? a.type === 'expense' : a.type === 'revenue');
  const bare = (n: string) => lower(n).replace(/ (expense|income|revenue)s?$/, '');
  const existingFor = (c: { label: string; kind: Kind; names: string[] }): AcctRef | undefined => {
    const exact = usable.find((a) => typeOk(a, c.kind) && bare(a.name) === bare(c.label));
    return exact ?? usable.find((a) => typeOk(a, c.kind) && c.names.some((n) => lower(a.name).includes(n)));
  };
  const propose = (type: NewAccountProposal['type'], name: string): NewAccountProposal => {
    const key = `${type}:${lower(name)}`;
    const have = newAccounts.get(key);
    if (have) { have.lines++; return have; }
    const code = nextCode(type, usedCodes);
    usedCodes.add(code);
    const p = { key, code, name, type, lines: 1 };
    newAccounts.set(key, p);
    return p;
  };

  const proposals: Proposal[] = lines.map((l): Proposal => {
    const p = propose1(l);
    const t = input.twins?.get(l.id);
    if (!t || p.action === 'match') return p;
    if (t.same) return { ...p, action: 'link', linkEntryId: t.entryId, accountId: t.otherAccountId, newAccountKey: null, rule: null, source: 'rules', confidence: 'high',
      reason: `Already recorded: ${entryName(t.number)} of ${t.date} moves this amount between ${t.between}. No second entry is made; this line is linked to it.` };
    return { ...p, duplicate: true, confidence: 'low', reason: `Possibly a duplicate: ${entryName(t.number)} of ${t.date} already moves this amount between ${t.between}. Check it before creating another. ${p.reason}` };
  });

  pairTransfers(lines, proposals, accounts);

  function propose1(l: WaitingLine): Proposal {
    const base = { source: 'rules' as 'rules' | 'apple', lineId: l.id, rule: null as Proposal['rule'], match: null as Candidate | null, accountId: null as string | null, newAccountKey: null as string | null };
    const own = (id: string) => id !== l.accountId;

    // 1. already in the books as a payment: one candidate only, so there is nothing to choose between
    const cands = matches.get(l.id) ?? [];
    if (cands.length === 1) {
      const c = cands[0]!;
      return { ...base, action: 'match', match: c, reason: `Same amount and account as ${c.kind === 'payment' ? 'payment' : 'bill payment'} #${c.number ?? 'draft'} (${c.party}), within 30 days`, confidence: 'high' };
    }

    // 1b. the person's own rules, in their order. A rule whose account cannot be used (gone, archived, kept by documents, or the bank account itself) is passed over.
    const nd = input.rules?.length ? normalizeForRule(l.description) : '';
    const fired = (input.rules ?? []).filter((r) => ruleFires(r, l, nd) && own(r.accountId) && usable.some((a) => a.id === r.accountId));
    if (fired.length) {
      const r = fired[0]!;
      const a = usable.find((x) => x.id === r.accountId)!;
      const others = fired.length - 1;
      return { ...base, rule: { id: r.id, name: r.name }, action: 'entry', accountId: a.id, confidence: 'high',
        reason: `Your rule “${r.name}” (the description ${KIND_WORDS[r.matchKind]} “${r.text}”) puts it in ${a.code} ${a.name}${others ? `; ${others} other rule${others === 1 ? '' : 's'} also matched, this one comes first in your list` : ''}` };
    }

    // 2. the same merchant decided before
    const k = merchantKey(l.description);
    const seen = k ? learned.get(k + (l.amount > 0n ? ' +' : ' -')) : undefined;
    if (seen) {
      const ranked = [...seen.entries()].filter(([id]) => own(id) && usable.some((a) => a.id === id)).sort((a, b) => b[1] - a[1]);
      if (ranked.length) {
        const [id, n] = ranked[0]!;
        const a = usable.find((x) => x.id === id)!;
        const agree = n === [...seen.values()].reduce((s, v) => s + v, 0);
        return { ...base, action: 'entry', accountId: id, reason: `You posted “${k}” to ${a.code} ${a.name} before${n > 1 ? ` (${n} times)` : ''}`, confidence: agree && n > 1 ? 'high' : 'medium' };
      }
    }

    // 3. a transfer between the person's own accounts: four or more digits that an account carries in its name or code
    const digits = [...l.description.matchAll(/\d{4,}/g)].map((m) => m[0]);
    for (const d of digits) {
      const hit = usable.find((a) => own(a.id) && (a.type === 'asset' || a.type === 'liability') && (a.name.includes(d) || a.code === d));
      if (hit) return { ...base, action: 'entry', accountId: hit.id, reason: `The description mentions ${d}, which is in the name of ${hit.code} ${hit.name}: a transfer between your accounts`, confidence: 'high' };
    }

    // 3b. money into a CARD (a liability) is never income: it is a payment toward the card, from one of the person's own bank accounts, or a refund of an expense
    const onCard = accounts.find((a) => a.id === l.accountId)?.type === 'liability';
    if (onCard && l.amount > 0n && /\b(payment|autopay|auto pay|thank you|ach deposit|e-?payment)\b/i.test(l.description)) {
      const banks = usable.filter((a) => own(a.id) && a.type === 'asset').sort((a, b) => a.code.localeCompare(b.code));
      if (banks.length) {
        const b = banks[0]!;
        return { ...base, action: 'entry', accountId: b.id, confidence: 'low',
          reason: banks.length === 1 ? `A payment toward the card, not income: it came from ${b.code} ${b.name}` : `A payment toward the card, not income. It came from one of your bank accounts (${banks.length} could have): ${b.code} ${b.name} is only the first, so check which one paid it` };
      }
    }

    // 4. a plain-words category
    const found = CATEGORIES.find((c) => c.words.test(l.description));
    const cat = found && (l.amount > 0n ? found.whenIn : found.whenOut) ? { ...found, ...(l.amount > 0n ? found.whenIn : found.whenOut)! } : found;
    if (cat) {
      const have = existingFor(cat);
      if (have) return { ...base, action: 'entry', accountId: have.id, reason: `“${cat.label}” in the description fits ${have.code} ${have.name}`, confidence: 'medium' };
      const np = propose(cat.kind === 'expense' ? 'expense' : 'revenue', cat.label);
      return { ...base, action: 'entry', newAccountKey: np.key, reason: `Looks like ${cat.label.toLowerCase()}, and there is no such account yet`, confidence: 'medium' };
    }

    // 5. nothing recognised: Apple's on-device model, if it was asked and gave an acceptable answer
    const ai = input.ai?.get(l.id);
    const aiAcct = ai && usable.find((a) => a.id === ai.accountId);
    if (ai && aiAcct) return { ...base, source: 'apple', action: 'entry', accountId: aiAcct.id, reason: `Apple’s on-device model suggests ${aiAcct.code} ${aiAcct.name}${ai.why ? `: ${ai.why}` : ''}. Check it`, confidence: 'low' };
    unplaced.push(l.id);

    // 6. nothing recognised: an Uncategorized account, existing or new, for the direction of the money
    // (money into a card that is no payment is a refund or credit, which reduces an expense, so it is not income either)
    const income = l.amount > 0n && accounts.find((a) => a.id === l.accountId)?.type !== 'liability';
    const label = income ? 'Uncategorized income' : 'Uncategorized expense';
    const have = usable.find((a) => typeOk(a, income ? 'income' : 'expense') && /uncategori[sz]ed|suspense/i.test(a.name));
    if (have) return { ...base, action: 'entry', accountId: have.id, reason: 'Nothing in the description says what this is; parked in your uncategorized account to sort out later', confidence: 'low' };
    const np = propose(income ? 'revenue' : 'expense', label);
    return { ...base, action: 'entry', newAccountKey: np.key, reason: 'Nothing in the description says what this is; a new uncategorized account is proposed to hold it until you decide', confidence: 'low' };
  }

  return { proposals, newAccounts: [...newAccounts.values()], unplaced };
}

/** Days apart at which two statements can still be showing the same transfer. */
const PAIR_DAYS = 5;
/**
 * The same transfer waiting on two statements (the bank's line out, the card's line in): one entry is made from the outgoing line and the other
 * line is linked to it. Only when at least one of the two already reads as a transfer to the other account, so a refund and a purchase of the
 * same amount are not taken for one.
 */
function pairTransfers(lines: WaitingLine[], proposals: Proposal[], accounts: AcctRef[]): void {
  const own = new Set(accounts.filter((a) => a.type === 'asset' || a.type === 'liability').map((a) => a.id));
  const at = new Map(proposals.map((p, i) => [p.lineId, i]));
  const free = (l: WaitingLine) => { const p = proposals[at.get(l.id)!]!; return p.action === 'entry' && !p.duplicate && !p.rule; };
  const day = (d: string) => Date.parse(d) / 86_400_000;
  const pairs: { out: WaitingLine; inn: WaitingLine; apart: number; named: number }[] = [];
  const ins = new Map<bigint, WaitingLine[]>();
  for (const l of lines) if (l.amount > 0n && own.has(l.accountId) && free(l)) (ins.get(l.amount) ?? ins.set(l.amount, []).get(l.amount)!).push(l);
  for (const out of lines) {
    if (out.amount >= 0n || !own.has(out.accountId) || !free(out)) continue;
    for (const inn of ins.get(-out.amount) ?? []) {
      const apart = Math.abs(day(inn.date) - day(out.date));
      if (inn.accountId === out.accountId || apart > PAIR_DAYS) continue;
      const po = proposals[at.get(out.id)!]!, pi = proposals[at.get(inn.id)!]!;
      const named = (po.accountId === inn.accountId ? 1 : 0) + (pi.accountId === out.accountId ? 1 : 0);
      const reads = named > 0 || (po.accountId !== null && own.has(po.accountId)) || (pi.accountId !== null && own.has(pi.accountId));
      if (reads) pairs.push({ out, inn, apart, named });
    }
  }
  pairs.sort((a, b) => b.named - a.named || a.apart - b.apart || a.out.date.localeCompare(b.out.date));
  const used = new Set<string>();
  const nameOf = (id: string) => { const a = accounts.find((x) => x.id === id)!; return `${a.code} ${a.name}`; };
  for (const { out, inn } of pairs) {
    if (used.has(out.id) || used.has(inn.id)) continue;
    used.add(out.id); used.add(inn.id);
    const o = at.get(out.id)!, i = at.get(inn.id)!;
    proposals[o] = { ...proposals[o]!, accountId: inn.accountId, newAccountKey: null, confidence: 'high', source: 'rules',
      reason: `A transfer to ${nameOf(inn.accountId)}: the same amount arrives there on ${inn.date}. One entry is made for both lines.` };
    proposals[i] = { ...proposals[i]!, action: 'link', linkLineId: out.id, accountId: out.accountId, newAccountKey: null, confidence: 'high', source: 'rules',
      reason: `The same transfer as the line of ${out.date} on ${nameOf(out.accountId)}. No second entry is made.` };
  }
}
