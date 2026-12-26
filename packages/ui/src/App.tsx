import { RowToggle, SortTable } from './SortTable.tsx';
import { createPortal } from 'react-dom';
import { Fragment, isValidElement, useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react';
import { FillPane } from './FillPane.tsx';
import { FitCard } from './FitCard.tsx';
import { AccountCodeInput, formatCode } from './AccountCodeInput.tsx';
import { GroupNameInput } from './GroupNameInput.tsx';
import { groupKey, groupRows, isHeaderCode } from './accountGroups.ts';
import { suggestCode, typeForCode } from './StatementDrop.tsx';
import { DataList, DataTable, useDataTable, type Column } from './DataTable.tsx';
import { Combobox } from './Combobox.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { DateInput, fd, fdText, setDateFormat } from './dates.tsx';
import { Field } from './Field.tsx';
import { ReasonModal } from './ReasonModal.tsx';
import { AiSettings } from './AiSettings.tsx';
import { ListBar, NoMatches, matches, useSearch } from './ListBar.tsx';
import { ExtraCrumbsContext, type ExtraCrumbs } from './Crumbs.tsx';
import { confirmBox } from './Confirm';
import { formatAmount, formatCompact, TAX_CATEGORIES, TAX_GROUPS, accentProblem, accentOnDark, isHex6 } from '@shared';
import {
  api, ApiFailure, getToken, setToken, takePendingSignIn, SHOW_DEV_PANEL,
  type Account, type AuditRow, type BalanceSheet, type BookCheck, type CompanyInfo, type DevLog, type Entry, type GeneralLedger, type IncomeStatement, type Issue,
  type PeriodsResult, type PublicUser, type Preview, type ReversalCheck, type SessionInfo, type Settings, type TrialBalance, type YearClose,
} from './api.ts';
import { CanContext, Login, Recover, Users, useCan } from './Auth.tsx';
import { FilterOwner, useSavedFilter } from './savedFilter.ts';
import { UserMenu } from './UserMenu.tsx';
import { Dashboard } from './Dashboard.tsx';
import { Notify, toast } from './Toast.tsx';
import { FilterButton } from './Filters.tsx';
import { version } from '../../../package.json';
import { JournalFilters, NO_JOURNAL_FILTER, journalFilterCount, passesJournalFilter, sideAccounts, sideText, type JournalFilter } from './JournalFilters.tsx';
import { AccountFilters, NO_FILTER, filterCount, passesFilter, type AccountFilter } from './AccountFilters.tsx';
import { RenumberAccounts } from './RenumberAccounts.tsx';
import { ProfileScreen } from './Profile.tsx';
import { keepLabelsTied } from './labels.ts';
import { ChooseCompany, CompanyFiles, CompanyScreen } from './Company.tsx';
import { appAdmin } from './appAdmin.ts';
import { StartLogin } from './Setup.tsx';
import { AllowanceSetting } from './Allowance.tsx';
import { BillWriteOffSetting } from './BillWriteOff.tsx';
import { AccrualOnly, AgingView, Customers, Documents, Payments, TaxRates } from './Sales.tsx';
import { Slideout, SlideoutActions } from './Slideout.tsx';
import { Attachments, CreateFilesField, DataScreen, FilesNotAttached, Recurring, useCreateFiles } from './Productivity.tsx';
import { BankScreen } from './Bank.tsx';
import { useFit } from './fit.ts';
import { HealthScreen, useHealth } from './Health.tsx';
import { gridEnter, gridPaste, pastedNumber } from './grid.ts';
import { useAccessibilityFixes } from './Accessibility.tsx';
import { CashFlowView, EquityStatementView, SalesTaxView } from './Reports2.tsx';
import { TaxYearView } from './TaxYear.tsx';
import { TaxReturnScreen } from './TaxReturn.tsx';
import { ApAgingView, BillPayments, PurchaseDocuments, Vendors } from './Purchases.tsx';
import { CompanySwitcher } from './CompanySwitcher.tsx';
import { Logo, LogoSetting } from './Logo.tsx';
import { LaunchAtLoginSwitch, useLaunchAtLogin } from './LaunchAtLogin.tsx';
import { Computers } from './Computers.tsx';
import { MailScreen, MailboxesScreen, useMailBadge } from './Mail.tsx';
import { PostmarkApp } from './MailClient.tsx';
import { NavIcon } from './NavIcon.tsx';
import { AppSwitcher, loadApp, saveApp, type AppName } from './AppSwitcher.tsx';
import { useOverlayExit } from './NewOverlay.ts';
import { BOOKS_CHANGED, ConflictNotice, LiveProvider, WorkingHere, confirmWithOthers, hereNote, isConflict, othersHere, useLiveTick } from './Live.tsx';
import { ChooseMode, ConnectScreen, LinkBanner, LinkProblem, getMode, getSpokeStatus, useLinkWatch, type SpokeStatus } from './Spoke.tsx';

type Tab = 'mail' | 'mailboxes' | 'dashboard' | 'customers' | 'invoices' | 'payments' | 'creditmemos' | 'vendors' | 'bills' | 'billpayments' | 'vendorcredits' | 'recurring' | 'bank' | 'data' | 'health' | 'journal' | 'accounts' | 'periods' | 'reports' | 'audit' | 'admin' | 'users' | 'computers' | 'company' | 'settings' | 'profile' | 'taxreturn';
const todayIso = () => new Date().toISOString().slice(0, 10);

type Boot =
  | { phase: 'loading' }
  | { phase: 'company' }
  | { phase: 'startlogin'; forgot?: boolean }
  | { phase: 'mode' }
  | { phase: 'connect'; notice?: string }
  | { phase: 'link'; status: Extract<SpokeStatus, { linked: true }> }
  | { phase: 'login'; company: string; autoUserName?: string }
  | { phase: 'ready'; session: SessionInfo }
  | { phase: 'error'; message: string };

/** Decides what to show first: choose a company, sign in, or the app itself. */
export function App() {
  useEffect(() => keepLabelsTied(), []); // every label names its field for a screen reader (labels.ts)
  const [boot, setBoot] = useState<Boot>({ phase: 'loading' });
  const [epoch, setEpoch] = useState(0);
  const forceLogin = useRef(false);
  // Spoke mode: this computer shows books kept on a server. `reauth` puts the sign-in box over the screen when the session ended
  // while the server was away, so the person comes back to the same screen (nothing unsaved is kept).
  const [spoke, setSpoke] = useState(false);
  const [reauth, setReauth] = useState(false);
  const spokeRef = useRef(false);
  spokeRef.current = spoke;
  const phaseRef = useRef<Boot['phase']>('loading');
  phaseRef.current = boot.phase;

  const start = useCallback(async (retry = true): Promise<void> => {
    try {
      // First: which mode is this computer in? A new installation asks; a computer connected to a server checks the link.
      const m = await getMode().catch(() => ({ mode: 'standalone' as const })); // an engine without the question is the older standalone one
      setSpoke(m.mode === 'spoke');
      if (m.mode === null) { setBoot({ phase: 'mode' }); return; }
      if (m.mode === 'spoke') {
        const link = await getSpokeStatus(true);
        if (!link.linked) { setBoot({ phase: 'connect' }); return; }
        if (link.state !== 'ok') { setBoot({ phase: 'link', status: link }); return; }
      }
      setReauth(false);
      // The first thing every start asks for: the Administrator's login (this computer's own screen; a connected computer signs in to the server instead).
      if (m.mode !== 'spoke' && !appAdmin.has()) {
        const a = await api<{ administrator: boolean }>('GET', '/api/company/start').catch(() => ({ administrator: false }));
        if (a.administrator) { setBoot({ phase: 'startlogin' }); return; }
      }
      const c = await api<CompanyInfo>('GET', '/api/company');
      if (!c.open) { setBoot({ phase: 'company' }); return; }
      let s = await api<SessionInfo>('GET', '/api/session');
      // After the start-up login (or choosing a file) the Administrator is signed in to the open file without being asked again.
      if ((s.loginRequired || forceLogin.current) && appAdmin.takeSilent()) {
        try { const r = await api<{ token: string }>('POST', '/api/session/login', { username: appAdmin.username(), password: appAdmin.password() }); setToken(r.token); forceLogin.current = false; s = await api<SessionInfo>('GET', '/api/session'); } catch { /* this file has other accounts: the usual sign-in */ }
      }
      // Once per start the company file picker is shown, even when the last file is already open.
      if (appAdmin.has() && !appAdmin.picked() && s.user) { setBoot({ phase: 'company' }); return; }
      if (s.loginRequired || forceLogin.current) setBoot({ phase: 'login', company: s.companyName, autoUserName: s.autoSignInEnabled ? s.user?.name : undefined });
      else { setBoot({ phase: 'ready', session: s }); setEpoch((e) => e + 1); }
    } catch (e) {
      if (retry && e instanceof ApiFailure && e.code === 'session_expired') return start(false);
      if (e instanceof ApiFailure && (e.code === 'hub_unavailable' || e.code === 'device_removed')) {
        const s = await getSpokeStatus(true).catch(() => null);
        if (s && s.linked) { setBoot({ phase: 'link', status: s.state === 'ok' ? { ...s, state: 'unavailable', message: e.message } : s }); return; }
      }
      setBoot({ phase: 'error', message: e instanceof Error ? e.message : 'Unknown error' });
    }
  }, []);
  useEffect(() => {
    void start();
    // In spoke mode, a sign-in that ended while the app is showing is asked for over the screen, not instead of it.
    const again = () => { if (spokeRef.current && phaseRef.current === 'ready') setReauth(true); else void start(); };
    const link = () => { void start(); };
    window.addEventListener('books:auth', again);
    window.addEventListener('books:company', again);
    window.addEventListener('books:link', link);
    return () => { window.removeEventListener('books:auth', again); window.removeEventListener('books:company', again); window.removeEventListener('books:link', link); };
  }, [start]);

  // Spoke mode: watch the link while a screen shows, and keep trying while the server is away at the start.
  const away = useLinkWatch(spoke && (boot.phase === 'ready' || boot.phase === 'company' || boot.phase === 'login'), (s) => setBoot({ phase: 'link', status: s }));
  useEffect(() => {
    if (boot.phase !== 'link' || boot.status.state !== 'unavailable') return;
    const t = window.setInterval(() => { void start(); }, 5000);
    return () => window.clearInterval(t);
  }, [boot, start]);

  if (boot.phase === 'loading') return <main className="muted">Loading…</main>;
  if (boot.phase === 'error') return <main><div className="banner err">{boot.message}</div><button data-icon="refresh" title="Try again" aria-label="Try again" className="btn" onClick={() => { void start(); }}>Try again</button></main>;
  if (boot.phase === 'mode') return <ChooseMode onChosen={(m) => { if (m === 'standalone') void start(); else setBoot({ phase: 'connect' }); }} />;
  if (boot.phase === 'connect') return <ConnectScreen notice={boot.notice} onConnected={() => { setToken(null); void start(); }} onBack={() => setBoot({ phase: 'mode' })} />;
  if (boot.phase === 'link')
    return <LinkProblem status={boot.status} onRetry={() => { void start(); }}
      onForgot={() => setBoot({ phase: 'connect', notice: boot.status.state === 'certificate_changed' ? 'The server looks different from before. Connect with a new code from its owner.' : 'This computer was removed from the server. Connect again with a new code from its owner.' })} />;
  if (boot.phase === 'startlogin') return boot.forgot
    ? <main style={{ minHeight: '100vh', boxSizing: 'border-box', padding: '0 14px', margin: '0 auto', maxWidth: 380, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}><Recover onBack={() => setBoot({ phase: 'startlogin' })} onSignedIn={() => { void start(); }} /></main>
    : <StartLogin onDone={() => { void start(); }} onForgot={() => setBoot({ phase: 'startlogin', forgot: true })} />;
  if (boot.phase === 'company') return <ChooseCompany onOpened={(signedIn) => { forceLogin.current = false; if (!signedIn) setToken(null); appAdmin.markPicked(); void start(); }} />;
  if (boot.phase === 'login')
    return <Login companyName={boot.company} autoUserName={boot.autoUserName} onDone={() => { forceLogin.current = false; void start(); }}
      onContinueAuto={() => { forceLogin.current = false; setToken(null); void start(); }} />;
  return (
    <>
      <LinkBanner status={away} />
      <div inert={reauth /* behind the sign-in-again overlay nothing can be reached by keyboard or screen reader */}><LiveProvider meId={boot.session.user!.id}><Main key={epoch} session={boot.session} spoke={spoke}
        onSwitchUser={() => { appAdmin.clear(); setToken(null); forceLogin.current = true; void start(); }}
        onSignedOut={() => { setToken(null); void start(); }}
        onReboot={() => { forceLogin.current = false; setToken(takePendingSignIn()); appAdmin.allowSilent(); void start(); }} /></LiveProvider></div>
      {reauth && (
        <div role="dialog" aria-modal="true" aria-label="Sign in again" ref={(el) => { if (el && !el.contains(document.activeElement)) el.querySelector<HTMLElement>('input')?.focus(); }} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'var(--bg)', color: 'var(--ink)', overflow: 'auto' }}>
          <Login companyName={boot.session.companyName} onDone={() => { setReauth(false); toast('You were signed out while the server was away. Anything that was not saved was not kept.', 'warn'); }} onContinueAuto={() => {}} />
        </div>
      )}
    </>
  );
}

function CompanyTab({ onSwitched, switching, encryption, kind }: { onSwitched: () => void; switching?: boolean; encryption?: boolean; kind: 'books' | 'return' }) {
  const [info, setInfo] = useState<CompanyInfo | null>(null);
  useEffect(() => { api<CompanyInfo>('GET', '/api/company').then(setInfo).catch(() => {}); }, []);
  if (!info || !info.open) return <span className="muted">Loading…</span>;
  return <CompanyScreen kind={kind} info={info} onSwitched={onSwitched} startSwitching={switching} startTab={encryption ? 'encryption' : undefined} />;
}

/** The small picture in front of each top-level menu entry. */

function Main({ session, spoke, onSwitchUser, onSignedOut, onReboot }: { session: SessionInfo; /** this computer shows books kept on a server: the server's own screens are not here */ spoke: boolean; onSwitchUser: () => void; onSignedOut: () => void; onReboot: () => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [tab, setTab] = useState<Tab>('dashboard'); // you land on the dashboard when you sign in
  const [params, setParams] = useState<any>(null);
  const go = useCallback((t: string, p?: unknown) => { setTab(t as Tab); setParams(p ?? null); }, []);
  // "New" in the menu makes the thing in an overlay on top of the page the person is on: the page, its search, scroll and open panel stay as they are.
  const [making, setMaking] = useState<{ tab: Tab; n: number } | null>(null);
  const startNew = useCallback((i: NewItem) => { if (i.tab === 'bank') { go(i.tab, { create: Date.now() }); return; } setMaking({ tab: i.tab, n: Date.now() }); }, [go]); // a statement import is a whole page of its own steps: it still opens that page
  const endNew = useCallback(() => { setMaking(null); window.dispatchEvent(new Event(BOOKS_CHANGED)); }, []);
  const [devOpen, setDevOpen] = useState(false); // collapsed until someone opens it
  // The menu can be hidden to give the page the whole width. The choice is a convenience of this device, so it lives in the browser.
  const [menuPref, setMenuPref] = useState(() => { try { return localStorage.getItem('menuOpen') !== 'no'; } catch { return true; } });
  const setMenu = (open: boolean) => { setMenuPref(open); try { localStorage.setItem('menuOpen', open ? 'yes' : 'no'); } catch { /* the choice just is not remembered */ } };
  // On a narrow window (a phone, or a page zoomed to 200% or more on a small screen) the menu stays folded to its icon column whatever was chosen, or it would leave no room
  // for the page (WCAG 1.4.10, reflow). It opens over the page when pointed at or tabbed into, and the choice for wide windows is kept.
  const [narrow, setNarrow] = useState(() => !!window.matchMedia?.('(max-width: 760px)')?.matches);
  useEffect(() => {
    const q = window.matchMedia?.('(max-width: 760px)');
    if (!q?.addEventListener) return;
    const on = () => setNarrow(q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  const menuOpen = menuPref && !narrow;
  const [appName, setAppName] = useState<AppName>(loadApp);
  const pickApp = (a: AppName) => { setAppName(a); saveApp(a); };
  const toggleMenu = () => { if (narrow) { setPeek(!peek); return; } setPeek(false); setMenu(!menuPref); };
  // While the menu is folded to icons, pointing at it (or tabbing into it) opens it over the page for as long as it is needed; choosing a page folds it back.
  const [peek, setPeekNow] = useState(false);
  const peekTimer = useRef<number | undefined>(undefined);
  const setPeek = (on: boolean, delay = 0) => { window.clearTimeout(peekTimer.current); if (delay) peekTimer.current = window.setTimeout(() => setPeekNow(on), delay); else setPeekNow(on); };
  const expanded = menuOpen || peek;
  const [recurringDue, setRecurringDue] = useState(0);
  // Only one menu group is open at a time. By default it is the group of the page you are on;
  // clicking another group's title shows that one instead. Going to a page resets to its group.
  const [pickedGroup, setPickedGroup] = useState<string | undefined>(undefined);
  useEffect(() => { setPickedGroup(undefined); }, [tab]);
  const health = useHealth();
  useAccessibilityFixes();
  const [fatal, setFatal] = useState<string | null>(null);
  const can = useCallback((p: string) => session.permissions.includes(p), [session]);
  // your own profile can change while you are using the app (name, picture), so the menu follows it
  const [meNow, setMeNow] = useState<PublicUser | null>(null);
  const me = meNow ?? session.user!;
  const postmarkAllowed = me.role === 'owner' || me.connector;
  const mailAllowed = (me.role === 'owner' || me.role === 'bookkeeper' || me.connector);
  const mailBadge = useMailBadge(me.role === 'owner' || me.connector, tab);
  const mailHeld = mailBadge.held;

  const reload = useCallback(async () => {
    try {
      const [s, a] = await Promise.all([api<Settings>('GET', '/api/settings'), api<Account[]>('GET', '/api/accounts')]);
      setSettings(s);
      setAccounts(a);
      setFatal(null);
    } catch (e) {
      setFatal(e instanceof Error ? e.message : 'Unknown error');
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  // Someone else changed something: the account list and settings every screen uses are read again with everything else.
  const liveTick = useLiveTick();
  useEffect(() => { if (liveTick) void reload(); }, [liveTick, reload]);
  // Nothing runs by itself, so say when recurring items are waiting. Checked now, when the window is used again, and after Recurring changes.
  const checkDue = useCallback(() => { api<{ due: number }[]>('GET', '/api/recurring').then((t) => setRecurringDue(t.reduce((a, x) => a + x.due, 0))).catch(() => {}); }, []);
  useEffect(() => { checkDue(); window.addEventListener('focus', checkDue); return () => window.removeEventListener('focus', checkDue); }, [checkDue]);
  useEffect(() => { checkDue(); }, [tab, checkDue]);
  // Whether the open company file is encrypted: the breadcrumb row shows a lock for it, a warning one when it is not. The Company screen announces changes.
  const [encrypted, setEncrypted] = useState<boolean | null>(null);
  useEffect(() => {
    const look = () => { api<CompanyInfo>('GET', '/api/company').then((i) => setEncrypted(i.open ? i.encrypted : null)).catch(() => {}); };
    look(); window.addEventListener('company-info-changed', look);
    return () => window.removeEventListener('company-info-changed', look);
  }, [tab]);

  // Branding comes from settings, not from code.
  useEffect(() => {
    if (!settings) return;
    // The brand colour is the primary button's fill under white text, and the colour of links and the chosen menu entry. On the light theme it is used as it is
    // (the engine refuses one that cannot be read). On the dark theme a link in that colour could not be read on the dark card, so the text colour is lightened until it can
    // (the button keeps the brand colour). A colour saved before the rule that fails on the light theme is darkened the same way, so nothing is ever unreadable.
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = () => {
      const c = settings.accentColor;
      if (!isHex6(c)) return;
      const root = document.documentElement.style;
      root.setProperty('--accent', dark?.matches ? accentOnDark(c) : c);
      root.setProperty('--accent-fill', c);
    };
    apply();
    dark?.addEventListener?.('change', apply);
    document.title = settings.productName;
    return () => dark?.removeEventListener?.('change', apply);
  }, [settings]);

  const [extraCrumbs, setExtraCrumbs] = useState<ExtraCrumbs | null>(null);
  // Books and Tax are separate applications over the same kind of file. A tax return file has no books: in Tax it opens on the return, and the menu holds only the return and the file's administration.
  const isReturn = settings?.kind === 'return';
  const inTax = appName === 'tax';
  useEffect(() => { if (inTax && isReturn && !['taxreturn', 'admin', 'audit', 'data', 'users', 'computers', 'company', 'profile', 'settings'].includes(tab)) setTab('taxreturn'); }, [inTax, isReturn, tab]);
  // after every hook: a fatal error that arrives on a later render must not change how many hooks Main runs (React would crash the screen instead of showing this)
  if (fatal) return <main><div className="banner err">{fatal}</div><button data-icon="refresh" title="Try again" aria-label="Try again" className="btn" onClick={reload}>Try again</button></main>;
  if (!settings) return <main className="muted">Loading…</main>;
  setDateFormat(settings.dateFormat); // every screen below writes its dates the way the company chose

  const fmt = (v: string) => formatAmount(v, settings.amountDecimals, settings.numberFormat);
  const compact = (v: string) => formatCompact(v, settings.numberFormat); // dashboard headline figures: 1.2K, 12.5M …
  /** Headline figures: short form with the currency symbol in front ("$1.2K", "-$300"); the code itself when the browser knows no symbol. */
  const symbol = (() => { try { return new Intl.NumberFormat('en', { style: 'currency', currency: settings.currency, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find((p) => p.type === 'currency')?.value ?? settings.currency; } catch { return settings.currency; } })();
  const headline = (v: string) => { const n = compact(v); return n.startsWith('-') ? `-${symbol}${n.slice(1)}` : `${symbol}${n}`; };
  const label: Record<string, string> = {
    recurring: recurringDue > 0 ? `Recurring (${recurringDue})` : 'Recurring',
    mail: mailHeld > 0 ? `Ingestion (${mailHeld})` : 'Ingestion',
    health: health && !health.ok ? 'Health ⚠' : 'Health',
  };
  // [page, label, params]: every report is its own menu item and opens the Reports page on that report
  type NavItem = [Tab, string, { report: ReportTab }?];
  // submenus are in alphabetical order; "All reports" stays first because it is the overview of the rest
  const alpha = (items: NavItem[], first = 0): NavItem[] => [...items.slice(0, first), ...items.slice(first).sort((a, b) => a[1].localeCompare(b[1]))];
  const booksGroups: { title: string; items: NavItem[] }[] = [
    { title: 'Dashboard', items: [['dashboard', 'Dashboard']] },
    { title: 'Sales', items: alpha([['customers', 'Customers'], ['invoices', 'Invoices'], ['payments', 'Payments'], ['creditmemos', 'Credit memos']]) },
    { title: 'Purchases', items: alpha([['vendors', 'Vendors'], ['bills', 'Bills'], ['billpayments', 'Bill payments'], ['vendorcredits', 'Vendor credits']]) },
    { title: 'Accounting', items: alpha([['journal', 'Journal'], ['bank', 'Bank'], ['recurring', label.recurring], ['accounts', 'Accounts'], ['periods', 'Periods']]) },
    ...(mailAllowed ? [{ title: 'Ingestion', items: [['mail', label.mail] as NavItem] }] : []),
    { title: 'Reports', items: alpha([['reports', 'All reports', { report: 'home' }], ...REPORTS.map(([r, text]): NavItem => ['reports', text, { report: r }])], 1) },
    { title: 'Administration', items: [['admin', 'Overview'], ['health', label.health], ['audit', 'Audit trail'], ['data', 'Import & export'], ...(postmarkAllowed ? [['mailboxes', 'Mailboxes'] as NavItem] : []), ...(can('users.manage') ? [['users', 'Users'] as NavItem] : []), ...(can('users.manage') && !spoke ? [['computers', 'Connected computers'] as NavItem] : []), ...(can('files.manage') ? [['company', 'Company'] as NavItem] : []), ['settings', 'Settings']] },
  ];

  const groups = inTax
    ? !isReturn ? [] : [{ title: 'Tax return', items: [['taxreturn', 'Tax return'] as NavItem] }, ...booksGroups.filter((g) => g.title === 'Administration').map((g) => ({ ...g, items: g.items.filter(([t]) => ['admin', 'audit', 'data', 'users', 'computers'].includes(t)) }))]
    : booksGroups;

  const isCurrent = ([t, , p]: NavItem) => t === tab && (!p || (params?.report ?? 'home') === p.report);
  // Where you are, as a trail: the menu group, then the page. Plain page names, without the counts and warnings the menu adds.
  const plain: Record<string, string> = { recurring: 'Recurring', health: 'Health', mail: 'Ingestion' };
  const crumbTrail: string[] = (() => {
    if (tab === 'profile') return ['My profile'];
    const g = groups.find((x) => x.items.some(isCurrent));
    const it = g?.items.find(isCurrent);
    if (!g || !it) return [];
    const name = plain[it[0]] ?? it[1];
    return g.items.length === 1 ? [name] : [g.title, name];
  })();

  const apps: AppName[] = ['books', ...(postmarkAllowed ? ['postmark' as const] : []), 'tax'];
  if (appName === 'postmark' && postmarkAllowed) return <PostmarkApp me={me} app={appName} apps={apps} onApp={pickApp} />;
  // The open file belongs to the other application (a tax return while in Books, or a company while in Tax): say so and offer this application's own files.
  // The open file belongs to the other application (a tax return while in Books, or a company while in Tax): the usual window stays behind, empty,
  // and a dialog over it offers this application's own files.
  const mismatch = inTax !== isReturn;

  return (
    <CanContext.Provider value={can}><FilterOwner.Provider value={`${session.user?.id}:${session.companyName}`}>
     <ExtraCrumbsContext.Provider value={setExtraCrumbs}>
      <div className={'app' + (devOpen ? ' dev-open' : '') + (menuOpen ? '' : ' menu-closed') + (!menuOpen && peek ? ' peek' : '')}>
        <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to the page</a>
        <nav id="mainmenu" aria-label="Main"
          onMouseEnter={() => { if (!menuOpen) setPeek(true, 120); }} onMouseLeave={() => setPeek(false, 180)}
          onFocus={() => { if (!menuOpen) setPeek(true); }} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPeek(false); }}
          onClick={(e) => { const b = (e.target as HTMLElement).closest('button'); if (b && !b.classList.contains('navtitle')) { setPeek(false); (document.activeElement as HTMLElement | null)?.blur(); } }}>
          <div className="navhead">
          <AppSwitcher app={appName} apps={apps} onPick={pickApp} />
          <button className="menutoggle" onClick={toggleMenu} aria-expanded={menuOpen} aria-controls="mainmenu" title={menuOpen ? 'Collapse menu' : 'Expand menu'} aria-label={menuOpen ? 'Collapse menu' : 'Expand menu'}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="0" /><path d="M9 4v16" /></svg>
          </button>
          </div>
          {groups.map((g) => {
            if (g.title === 'Administration') { // one entry that opens the Administration overview; the pages themselves are reached from there
              const here = g.items.some(isCurrent);
              return <Fragment key={g.title}>{!isReturn && !inTax && <NewMenu can={can} onNew={startNew} />}<div className="navgroup bottom"><button className={'navtop' + (here ? ' on' : '')} title={g.title} aria-current={here ? 'page' : undefined} onClick={() => go('admin')}><NavIcon name={g.title} /><span>{g.title}</span><span className="appversion">v{version}</span></button></div></Fragment>;
            }
            if (g.items.length === 1) { const [t, text, p] = g.items[0]; return <button key={g.title} title={g.title} className={'navtop' + (isCurrent(g.items[0]) ? ' on' : '')} aria-current={isCurrent(g.items[0]) ? 'page' : undefined} onClick={() => go(t, p)}><NavIcon name={g.title} /><span>{text}</span></button>; }
            const hasCurrent = g.items.some(isCurrent);
            const currentGroup = groups.find((x) => x.items.some(isCurrent))?.title;
            const open = (pickedGroup ?? currentGroup) === g.title;
            return (
              <div key={g.title} className={'navgroup' + (g.title === 'Administration' ? ' bottom' : '')}>
                <button className={'navtitle' + (hasCurrent ? ' has-current' : '')} aria-expanded={open && expanded} title={g.title}
                  onClick={() => { if (!expanded) { setPeek(true); setPickedGroup(g.title); } else if (!open) setPickedGroup(g.title); else if (!hasCurrent) setPickedGroup(''); }}>
                  <span className="navlabel"><NavIcon name={g.title} /><span>{g.title}</span></span><svg className={'chev' + (open ? ' open' : '')} aria-hidden="true" viewBox="0 0 12 12" width="14" height="14"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </button>
                {open && expanded && <div role="group" aria-label={g.title} className="navitems">
                  {g.items.map((it) => <button key={it[0] + (it[2]?.report ?? '')} className={isCurrent(it) ? 'on' : ''} aria-current={isCurrent(it) ? 'page' : undefined} onClick={() => go(it[0], it[2])}>{it[1]}</button>)}
                </div>}
              </div>
            );
          })}
        </nav>
        <main id="main" tabIndex={-1}>
          <div className="crumbs">
            <div role="navigation" aria-label="You are here">
              <ol>{(() => {
                const all = [...crumbTrail, ...(extraCrumbs?.items ?? [])];
                return all.map((c, i) => {
                  const step = extraCrumbs && i === crumbTrail.length - 1; // the page that the extra steps came from: a way back
                  return <li key={i} title={c} aria-current={i === all.length - 1 ? 'page' : undefined}>{step ? <button className="crumblink" onClick={extraCrumbs.back}>{c}</button> : c}</li>;
                });
              })()}</ol>
            </div>
            <span className="companyname" title={`${settings.name} · ${settings.currency}`}>
              {encrypted === false && <button className="nolock" title="This company file is not encrypted. Anyone who can open this computer's folders can read it. Click to protect it with a password." aria-label="Company file is not encrypted. Open encryption settings" onClick={() => go('company', { encryption: Date.now() })}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="0" /><path d="M8 11V7a4 4 0 0 1 7.5-2" /></svg>
              </button>}
              {encrypted === true && <span className="yeslock" role="img" title="This company file is encrypted with a password." aria-label="Company file is encrypted">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="0" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
              </span>}
              <Logo version={settings.logoVersion} />
              <CompanySwitcher kind={isReturn ? 'return' : 'books'} name={settings.name} currency={settings.currency} canSwitch={can('files.manage')} onOpened={onReboot} onAll={() => go('company', { switching: Date.now() })} />
            </span>
            <UserMenu me={me} profileOpen={tab === 'profile'} onProfile={() => go('profile')} onSwitchCompany={can('files.manage') ? () => go('company', { switching: Date.now() }) : undefined}
              onLogOut={async () => { if (getToken()) { try { await api('POST', '/api/session/logout', {}); } catch { /* the token is dropped locally either way */ } } onSwitchUser(); }} />
          </div>
          {!mismatch && (<>
          {/* above every screen, so a screen that fills the window measures itself with it in place */}
          {health && !health.ok && tab !== 'health' && (
            <div className="banner err" role="alert" style={{ marginBottom: 14 }}>
              “Check my books” found {health.failing.length} problem{health.failing.length === 1 ? '' : 's'}: {health.failing.slice(0, 3).join('; ')}{health.failing.length > 3 ? '…' : ''}. <button className="btn" onClick={() => go('health')}>See what to do</button>
            </div>
          )}
          {tab === 'dashboard' && !isReturn && <Dashboard fmt={fmt} compact={compact} headline={headline} go={go} />}
          {tab === 'customers' && <Customers key={JSON.stringify(params)} fmt={fmt} go={go} params={params} defaultTerms={settings.defaultTermsDays} accounts={accounts} settings={settings} />}
          {tab === 'invoices' && <Documents key={'i' + JSON.stringify(params)} kind="invoice" fmt={fmt} go={go} params={params} accounts={accounts} settings={settings} />}
          {tab === 'payments' && <Payments key={'p' + JSON.stringify(params)} fmt={fmt} go={go} params={params} accounts={accounts} settings={settings} />}
          {tab === 'creditmemos' && <Documents key={'c' + JSON.stringify(params)} kind="credit_memo" fmt={fmt} go={go} params={params} accounts={accounts} settings={settings} />}
          {tab === 'vendors' && <Vendors key={JSON.stringify(params)} fmt={fmt} go={go} params={params} defaultTerms={settings.defaultTermsDays} accounts={accounts} settings={settings} />}
          {tab === 'bills' && <PurchaseDocuments key={'b' + JSON.stringify(params)} kind="bill" fmt={fmt} go={go} params={params} accounts={accounts} settings={settings} onAccountsChanged={reload} />}
          {tab === 'billpayments' && <BillPayments key={'bp' + JSON.stringify(params)} fmt={fmt} go={go} params={params} accounts={accounts} settings={settings} />}
          {tab === 'vendorcredits' && <PurchaseDocuments key={'vc' + JSON.stringify(params)} kind="vendor_credit" fmt={fmt} go={go} params={params} accounts={accounts} settings={settings} />}
          {tab === 'taxreturn' && isReturn && <TaxReturnScreen fmt={fmt} />}
          {tab === 'health' && <HealthScreen go={go} />}
          {tab === 'recurring' && <Recurring key={JSON.stringify(params)} accounts={accounts} go={go} create={!!params?.create} />}
          {tab === 'bank' && <BankScreen key={JSON.stringify(params)} fmt={fmt} accounts={accounts} go={go} params={params} onAccountsChanged={reload} />}
          {tab === 'mailboxes' && postmarkAllowed && <MailboxesScreen me={me} onChanged={() => mailBadge.check()} />}
          {tab === 'mail' && mailAllowed && <MailScreen me={me} companyName={session.companyName} onChanged={() => mailBadge.check()} go={go} />}
          {tab === 'data' && <DataScreen fmt={fmt} />}
          {tab === 'journal' && <Journal key={JSON.stringify(params)} accounts={accounts} settings={settings} fmt={fmt} create={!!params?.create} />}
          {tab === 'accounts' && <Accounts key={JSON.stringify(params)} accounts={accounts} onChanged={reload} create={!!params?.create} />}
          {tab === 'periods' && <Periods fmt={fmt} />}
          {tab === 'reports' && <Reports key={params?.report ?? 'home'} report={(params?.report ?? 'home') as ReportTab} fmt={fmt} accounts={accounts} settings={settings} go={go} />}
          {tab === 'admin' && <AdminHome mailboxes={postmarkAllowed} go={go} healthBad={!!health && !health.ok} spoke={spoke} devOpen={devOpen} onToggleDev={() => setDevOpen(!devOpen)} />}
          {tab === 'audit' && <Audit />}
          {tab === 'users' && <Users me={me} onChanged={() => { void reload(); }} onProfile={(u) => { if (u.id === me.id) setMeNow(u); }} />}
          {tab === 'computers' && can('users.manage') && !spoke && <Computers onSignedOut={onSignedOut} />}
          {tab === 'profile' && <ProfileScreen me={me} onChanged={setMeNow} />}
          {tab === 'company' && <CompanyTab kind={isReturn ? 'return' : 'books'} key={JSON.stringify(params)} switching={!!params?.switching} encryption={!!params?.encryption} onSwitched={onReboot} />}
          {tab === 'settings' && <SettingsScreen settings={settings} accounts={accounts} onSaved={(s) => setSettings(s)} />}
          {/* last, so its panels sit on top of the page's own */}
          {making && (() => {
            const oparams = { create: making.n, overlay: true, onExit: endNew };
            const ogo = (t: string, p?: unknown) => { setMaking(null); go(t, p); }; // following a link out of the overlay is the person's own choice to leave the page
            const t = making.tab;
            return <div className="newhost" key={making.n}>
              {t === 'customers' && <Customers fmt={fmt} go={ogo} params={oparams} defaultTerms={settings.defaultTermsDays} accounts={accounts} settings={settings} />}
              {t === 'vendors' && <Vendors fmt={fmt} go={ogo} params={oparams} defaultTerms={settings.defaultTermsDays} accounts={accounts} settings={settings} />}
              {t === 'invoices' && <Documents kind="invoice" fmt={fmt} go={ogo} params={oparams} accounts={accounts} settings={settings} />}
              {t === 'creditmemos' && <Documents kind="credit_memo" fmt={fmt} go={ogo} params={oparams} accounts={accounts} settings={settings} />}
              {t === 'payments' && <Payments fmt={fmt} go={ogo} params={oparams} accounts={accounts} settings={settings} />}
              {t === 'bills' && <PurchaseDocuments kind="bill" fmt={fmt} go={ogo} params={oparams} accounts={accounts} settings={settings} onAccountsChanged={reload} />}
              {t === 'vendorcredits' && <PurchaseDocuments kind="vendor_credit" fmt={fmt} go={ogo} params={oparams} accounts={accounts} settings={settings} />}
              {t === 'billpayments' && <BillPayments fmt={fmt} go={ogo} params={oparams} accounts={accounts} settings={settings} />}
              {t === 'recurring' && <Recurring accounts={accounts} go={ogo} create onExit={endNew} />}
              {t === 'journal' && <Journal accounts={accounts} settings={settings} fmt={fmt} create onExit={endNew} />}
              {t === 'accounts' && <Accounts accounts={accounts} onChanged={reload} create onExit={endNew} />}
            </div>;
          })()}
          </>)}
        </main>
        {mismatch && (
          <Modal title={inTax ? 'Choose a tax return' : 'Choose a company'} dismissible={false} wide sharp onClose={() => undefined}>
            <p className="sub" style={{ marginTop: 0 }}>{inTax ? `The file that is open, ${settings.name}, is a company. Open a tax return to work in Tax, or start a new one.` : `The file that is open, ${settings.name}, is a tax return. Open a company to work in Books, or start a new one.`}</p>
            <CompanyFiles kind={inTax ? 'return' : 'books'} canDelete={can('files.manage')} onOpened={onReboot} />
            <ModalActions>
              <span className="spacer" />
              <button type="button" className="btn cancel" onClick={() => pickApp(inTax ? 'books' : 'tax')}>{inTax ? 'Go to Books' : 'Go to Tax'}</button>
            </ModalActions>
          </Modal>
        )}
        {SHOW_DEV_PANEL && devOpen && <DevPanel />}
      </div>
     </ExtraCrumbsContext.Provider>
    </FilterOwner.Provider></CanContext.Provider>
  );
}

// ---------------------------------------------------------------- Journal

function Journal({ accounts, settings, fmt, create, onExit }: { accounts: Account[]; settings: Settings; fmt: (v: string) => string; create?: boolean; onExit?: () => void }) {
  const can = useCan();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [open, setOpen] = useState<string | 'new' | null>(create ? 'new' : null);
  useOverlayExit({ onExit }, open);
  const [q, setQ] = useSearch();
  const [error, setError] = useState<string | null>(null);

  // All entries, or only the drafts or the posted ones: the same table with one more filter.
  const [list, setList] = useState<'all' | 'draft' | 'posted'>('all');
  const load = useCallback(async () => {
    try { const all = await api<Entry[]>('GET', '/api/entries'); setEntries(all); setError(null); return all; }
    catch (e) { setError(e instanceof Error ? e.message : 'Failed to load'); return []; }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // an entry opened from another one (its reversal, say) brings up the tab it is listed on
  const openEntry = async (id: string) => { const e = (await load()).find((x) => x.id === id); if (e) setList((cur) => (cur === 'all' || cur === e.status ? cur : 'all')); setOpen(id); };
  // Something was made in the "New" overlay over this page: read the list again, keeping the search, the scroll and the open panel.
  useEffect(() => { const again = () => { void load(); }; window.addEventListener(BOOKS_CHANGED, again); return () => window.removeEventListener(BOOKS_CHANGED, again); }, [load]);
  const [postableIds, setPostableIds] = useState<ReadonlySet<string>>(new Set()); // drafts that would actually post now, asked of the engine so the screen never guesses the rules
  useEffect(() => { if (can('entries.write')) api<{ ids: string[] }>('GET', '/api/entries/postable').then((r) => setPostableIds(new Set(r.ids))).catch(() => setPostableIds(new Set())); }, [entries, can]);
  const drafts = entries.filter((e) => e.status === 'draft').length;
  const [jfilter, setJfilter] = useSavedFilter<JournalFilter>('journal', NO_JOURNAL_FILTER);
  const [jfiltering, setJfiltering] = useState(false);
  const listed = list === 'all' ? entries : entries.filter((e) => e.status === list);
  // what the filters and the search leave, over all entries: the tabs count these, and the open tab lists its share of them
  const matched = entries.filter((e) => passesJournalFilter(e, jfilter) && matches(q, sideAccounts(e, 'from').map((a) => a.code + ' ' + a.name).join(' '), sideAccounts(e, 'to').map((a) => a.code + ' ' + a.name).join(' '), e.number, e.date, fd(e.date), e.memo, e.status, e.reversalOf ? 'reversal' : '', e.reversedBy !== null ? 'reversed' : '', fmt(e.totalDebit), e.totalDebit));
  const shownEntries = list === 'all' ? matched : matched.filter((e) => e.status === list);
  const matchedDrafts = matched.filter((e) => e.status === 'draft').length;
  // A reversal holds the entry it reversed, shown the way accounts show their groups: closed until the chevron is pressed.
  const [openPairs, setOpenPairs] = useState<ReadonlySet<string>>(new Set());
  const reversals = new Map(shownEntries.filter((e) => e.reversalOf && shownEntries.some((o) => o.id === e.reversalOf)).map((e) => [e.id, e.reversalOf!]));
  const nestedIds = new Set(reversals.values());
  const columns: Column<Entry>[] = [
    ...(reversals.size === 0 ? [] : [{ key: 'chev', label: 'Reversed entry', className: 'chevcol', style: { width: 32, minWidth: 32, padding: '0 4px' },
      cell: (e: Entry) => {
        if (!reversals.has(e.id)) return null;
        const isOpen = flat || openPairs.has(e.id);
        return <button type="button" className="chevbtn" aria-expanded={isOpen} aria-label={`${isOpen ? 'Collapse' : 'Expand'} reversal ${e.number} (1 reversed entry)`} disabled={flat}
          onClick={(ev) => { ev.stopPropagation(); setOpenPairs((cur) => { const next = new Set(cur); if (next.has(e.id)) next.delete(e.id); else next.add(e.id); return next; }); }}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: isOpen ? 'rotate(90deg)' : undefined, transition: 'transform .12s' }}><path d="M4 2l4 4-4 4" /></svg>
        </button>;
      } }]),
    { key: 'number', header: 'No.', sort: 'number', value: (e) => e.number, cell: (e) => !flat && nestedIds.has(e.id) ? <span style={{ paddingLeft: 20 }}>{e.number ?? '—'}</span> : e.number ?? '—' },
    { key: 'date', header: 'Date', sort: 'date', value: (e) => e.date, cell: (e) => fd(e.date) },
    { key: 'memo', header: 'Memo', sort: 'text', value: (e) => e.memo, cell: (e) => { const text = e.memo || <span className="muted">(no memo)</span>; return !flat && (nestedIds.has(e.id) || reversals.has(e.id)) ? <span style={{ paddingLeft: nestedIds.has(e.id) ? 24 : 0, fontWeight: reversals.has(e.id) ? 600 : undefined }}>{text}</span> : text; } },
    { key: 'from', header: 'From', sort: 'text', value: (e) => sideText(e, 'from'), cell: (e) => <span title={sideAccounts(e, 'from').map((a) => `${a.code} · ${a.name}`).join('\n')}>{sideText(e, 'from') || <span className="muted">—</span>}</span> },
    { key: 'to', header: 'To', sort: 'text', value: (e) => sideText(e, 'to'), cell: (e) => <span title={sideAccounts(e, 'to').map((a) => `${a.code} · ${a.name}`).join('\n')}>{sideText(e, 'to') || <span className="muted">—</span>}</span> },
    { key: 'status', header: 'Status', sort: 'text', value: (e) => e.status, cell: (e) => (<>
      <span className={'chip ' + e.status}>{e.status}</span>{' '}
      {e.reversalOf && <span className="chip rev">reversal</span>}
      {e.reversedBy !== null && <span className="chip rev">reversed by {e.reversedBy}</span>}
    </>) },
    { key: 'amount', header: 'Amount', align: 'right', sort: 'amount', value: (e) => e.totalDebit, cell: (e) => fmt(e.totalDebit) },
  ];
  const table = useDataTable(shownEntries, columns);
  // As on Accounts: a search, a filter or another sort order shows every matching entry, flat.
  const flat = q.trim() !== '' || journalFilterCount(jfilter) > 0 || table.sort !== null;
  const rows = flat ? table.rows : table.rows.filter((e) => !nestedIds.has(e.id)).flatMap((e) => {
    const original = openPairs.has(e.id) ? table.rows.find((o) => o.id === reversals.get(e.id)) : undefined;
    return original ? [e, original] : [e];
  });
  // Selecting drafts like files: click selects one (and opens it), Ctrl/Cmd-click adds or removes one, Shift-click takes the range from the last click.
  // Posted entries are never selected, so the account change below can only reach drafts.
  const [sel, setSel] = useState<string[]>([]);
  const anchor = useRef<string | null>(null);
  const [changing, setChanging] = useState(false);
  const shownKey = shownEntries.map((e) => e.id + e.status).join();
  // Keep only what can still be acted on: a selected entry that was posted, deleted or hidden by the search leaves the selection.
  useEffect(() => { setSel((cur) => { const ok = new Set(shownEntries.filter((e) => e.status === 'draft').map((e) => e.id)); const next = cur.filter((id) => ok.has(id)); return next.length === cur.length ? cur : next; }); }, [shownKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (sel.length === 0) return;
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && !document.querySelector('dialog[open]')) setSel([]); };
    window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc);
  }, [sel.length]);
  const pick = (ev: React.MouseEvent, e: Entry) => {
    const draft = e.status === 'draft';
    if (ev.shiftKey && anchor.current && rows.some((x) => x.id === anchor.current)) {
      const onScreen = rows; // the order the person sees, sorted or not
      const ids = onScreen.map((x) => x.id);
      const [a, b] = [ids.indexOf(anchor.current), ids.indexOf(e.id)].sort((x, y) => x - y) as [number, number];
      const range = onScreen.slice(a, b + 1).filter((x) => x.status === 'draft').map((x) => x.id);
      setSel((cur) => (ev.ctrlKey || ev.metaKey ? [...new Set([...cur, ...range])] : range)); // the anchor stays, so the range can be changed with another Shift-click
      setOpen(null); return;
    }
    if (ev.ctrlKey || ev.metaKey) {
      if (!draft) return;
      anchor.current = e.id;
      setSel((cur) => (cur.includes(e.id) ? cur.filter((x) => x !== e.id) : [...cur, e.id]));
      setOpen(null); return;
    }
    anchor.current = e.id;
    setSel(draft ? [e.id] : []);
    setOpen(e.id);
  };
  const chosen = entries.filter((e) => sel.includes(e.id) && e.status === 'draft');
  const [posting, setPosting] = useState(false);
  // Post all acts on what is in front of the person: the drafts the search and the filters leave.
  const shownDrafts = shownEntries.filter((e) => e.status === 'draft');
  const toPost = shownDrafts.filter((e) => postableIds.has(e.id));
  const postable = toPost.length;
  const postAll = async () => {
    const stuck = shownDrafts.length - postable;
    const hidden = drafts - shownDrafts.length;
    if (!await confirmBox(`Post ${postable} draft ${postable === 1 ? 'entry' : 'entries'}${stuck > 0 ? ` (${stuck} more cannot be posted and stay drafts)` : ''}?${hidden > 0 ? ` ${hidden} other ${hidden === 1 ? 'draft is' : 'drafts are'} hidden by your search or filters and will not be posted.` : ''} Posted entries are locked.`)) return;
    setPosting(true);
    try {
      const r = await api<{ posted: unknown[]; skipped: { date: string; memo: string; reason: string }[] }>('POST', '/api/entries/post-chosen', { ids: toPost.map((e) => e.id) });
      if (r.posted.length) toast(`Posted ${r.posted.length} ${r.posted.length === 1 ? 'entry' : 'entries'}.`);
      setError(r.skipped.length ? `${r.skipped.length} left as ${r.skipped.length === 1 ? 'a draft' : 'drafts'}: ${r.skipped.map((s) => `${fd(s.date)} ${s.memo || '(no memo)'} — ${s.reason}`).join(' · ')}` : null);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not post'); }
    finally { setPosting(false); await load(); }
  };

  // an open entry takes the right side of the page and the table narrows to what is left, instead of the panel covering it
  const panelOpen = !!open && open !== 'new';
  useEffect(() => {
    if (!panelOpen) return;
    const m = document.querySelector('main');
    m?.classList.add('squeezed');
    return () => m?.classList.remove('squeezed');
  }, [panelOpen]);

  return (
    <>
      <h1 className="sronly">Journal</h1>
      <ListBar query={q} onQuery={setQ} what="journal entries" lead={<FilterButton count={journalFilterCount(jfilter)} open={jfiltering} onClick={() => setJfiltering(!jfiltering)} />} tip="Posted entries are locked. Fix a mistake by reversing the entry and entering a new one.">
        <button className="btn" disabled={!can('entries.write') || chosen.length === 0}
          title={!can('entries.write') ? 'Your role cannot change entries' : chosen.length === 0 ? 'Select drafts first: click, Ctrl-click to add one, Shift-click for a range' : ''}
          onClick={() => setChanging(true)}>Change account{chosen.length > 0 ? ` (${chosen.length})` : ''}</button>
        {list === 'draft' && <button className="btn primary" disabled={!can('entries.write') || postable === 0 || posting}
          title={!can('entries.write') ? 'Your role cannot post entries' : postable === 0 ? (drafts === 0 ? 'There are no drafts to post' : shownDrafts.length === 0 ? 'No drafts match your search or filters' : 'None of these drafts can be posted yet: open one to see why') : ''}
          onClick={() => void postAll()}>Post all{postable > 0 ? ` (${postable})` : ''}</button>}
      </ListBar>
      {jfiltering && <JournalFilters entries={entries} filter={jfilter} onChange={setJfilter} onClose={() => setJfiltering(false)} />}
      <Notify kind="err" message={error} />
      <div className="sronly" role="status" aria-live="polite">{chosen.length > 1 ? `${chosen.length} drafts selected` : ''}</div>
      <div className="tabs" role="tablist" aria-label="Journal entries" style={{ marginBottom: 10 }}>
        {([['all', 'All', matched.length], ['draft', 'Drafts', matchedDrafts], ['posted', 'Posted', matched.length - matchedDrafts]] as const).map(([id, label, n]) => (
          <button key={id} type="button" role="tab" aria-selected={list === id} className={list === id ? 'on' : ''} onClick={() => { setList(id); setSel([]); setOpen(null); }}>{label} ({n})</button>
        ))}
      </div>
      <FitCard>
        <DataTable table={{ ...table, rows }} rowKey={(e) => e.id} multiselectable
          empty={q.trim() && listed.length > 0 ? <NoMatches query={q} /> : journalFilterCount(jfilter) > 0 && listed.length > 0 ? 'No entries match the filters.' : entries.length === 0 ? 'No entries yet. Create your first one.' : list === 'draft' ? 'No drafts waiting.' : 'Nothing posted yet.'}
          isSelected={(e) => open === e.id || sel.includes(e.id)}
          rowProps={(e) => ({ className: !flat && reversals.has(e.id) ? 'grouphead' : undefined, onMouseDown: (ev) => { if (ev.shiftKey) ev.preventDefault(); } })}
          onRowClick={pick} />
      </FitCard>
      {open && open !== 'new' && <EntrySlideout tone={open === 'new' || entries.find((x) => x.id === open)?.status === 'draft' ? 'draft' : entries.find((x) => x.id === open)?.status === 'posted' ? (entries.find((x) => x.id === open)?.reversalOf ? 'reversal' : 'posted') : undefined} title={open === 'new' ? 'New journal entry' : (() => { const e = entries.find((x) => x.id === open); return `${e?.status === 'posted' ? 'Posted' : 'Draft'} - ${e?.memo || '(no memo)'}`; })()}
        onClose={() => { setOpen(null); void load(); }}>
        {(tab) => <EntryEditor key={open} tab={tab} accounts={accounts} settings={settings} fmt={fmt} entry={open === 'new' ? undefined : entries.find((e) => e.id === open)}
          onClose={() => { setOpen(null); void load(); }}
          onSaved={async () => { await load(); }}
          onOpen={openEntry} />}
      </EntrySlideout>}
      {changing && <ChangeAccountDialog entries={chosen} accounts={accounts} settings={settings}
        onClose={() => setChanging(false)}
        onDone={async (failed) => { setChanging(false); setError(failed.length ? `${failed.length} could not be changed and stay as they were: ${failed.map((f) => `${fd(f.date)} ${f.memo || '(no memo)'} — ${f.reason}`).join(' · ')}` : null); await load(); }} />}
      {open === 'new' && (
        <Modal title="New journal entry" dismissible={false} onClose={() => { setOpen(null); void load(); }}>
          <EntryEditor key="new" accounts={accounts} settings={settings} fmt={fmt}
            onClose={() => { setOpen(null); void load(); }}
            onOpen={openEntry} />
        </Modal>
      )}
    </>
  );
}

/** Replaces one account with another on every line that uses it, across the chosen drafts. Each draft is saved with the same call the entry editor uses,
 *  so the engine's rules (draft only, no control or archived account, a closed period, someone else's newer edit) apply to each one and a refusal leaves that draft untouched. */
function ChangeAccountDialog({ entries, accounts, settings, onClose, onDone }: {
  entries: Entry[]; accounts: Account[]; settings: Settings; onClose: () => void; onDone: (failed: { date: string; memo: string; reason: string }[]) => Promise<void> | void;
}) {
  const controlIds = new Set([settings.receivablesAccountId, settings.depositsAccountId, settings.payablesAccountId, settings.prepaymentsAccountId]);
  const used = new Map<string, number>(); // account id -> how many of the chosen entries use it
  for (const e of entries) for (const id of new Set(e.lines.map((l) => l.accountId))) used.set(id, (used.get(id) ?? 0) + 1);
  const fromOptions = [...used.entries()].map(([id, n]) => { const a = accounts.find((x) => x.id === id); return { value: id, label: a ? `${a.code} · ${a.name}` : id, hint: `${n} of ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}` }; }).sort((x, y) => x.label.localeCompare(y.label));
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const toOptions = accounts.filter((a) => !a.archived && !controlIds.has(a.id) && a.id !== from).map((a) => ({ value: a.id, label: `${a.code} · ${a.name}` }));
  const affected = entries.filter((e) => e.lines.some((l) => l.accountId === from));
  const apply = async () => {
    setBusy(true);
    const failed: { date: string; memo: string; reason: string }[] = [];
    let changed = 0;
    for (const e of affected) {
      try {
        await api<Entry>('PUT', `/api/entries/${e.id}`, {
          date: e.date, memo: e.memo, baseRev: e.rev ?? 0,
          lines: e.lines.map((l) => ({ accountId: l.accountId === from ? to : l.accountId, debit: l.debit, credit: l.credit, memo: l.memo })),
        });
        changed++;
      } catch (err) { failed.push({ date: e.date, memo: e.memo, reason: err instanceof Error ? err.message : 'Could not be changed' }); }
    }
    if (changed) toast(`Changed the account on ${changed} ${changed === 1 ? 'entry' : 'entries'}.`);
    setBusy(false);
    await onDone(failed);
  };
  return (
    <Modal title="Change account" dismissible={false} onClose={onClose}>
      <p className="muted" style={{ marginTop: 0 }}>On the {entries.length} selected {entries.length === 1 ? 'draft' : 'drafts'}, every line on the first account moves to the second. Nothing is posted.</p>
      <label className="f" htmlFor="chg-from">Replace this account</label>
      <Combobox id="chg-from" value={from} onChange={(v) => { setFrom(v); if (v === to) setTo(''); }} options={fromOptions} placeholder="Choose an account used by the selection" style={{ width: '100%' }} autoFocus />
      <label className="f" htmlFor="chg-to" style={{ marginTop: 10 }}>With this account</label>
      <Combobox id="chg-to" value={to} onChange={setTo} options={toOptions} placeholder="Choose the new account" disabled={!from} style={{ width: '100%' }} />
      {from && <p className="muted" style={{ marginBottom: 0 }}>{affected.length} {affected.length === 1 ? 'entry uses' : 'entries use'} this account and will change.</p>}
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" />
        <button className="btn primary" disabled={busy || !from || !to || affected.length === 0} onClick={() => void apply()}>{busy ? 'Changing…' : `Change ${affected.length || ''} ${affected.length === 1 ? 'entry' : 'entries'}`.replace(/\s+/g, ' ')}</button>
      </ModalActions>
    </Modal>
  );
}

type DraftLine = { accountId: string; debit: string; credit: string; memo: string };
const blankLine = (): DraftLine => ({ accountId: '', debit: '', credit: '', memo: '' });

function EntryEditor({ accounts, settings, fmt, entry, tab, onClose, onOpen, onSaved }: {
  accounts: Account[]; settings: Settings; fmt: (v: string) => string; entry?: Entry; /** Inside a tabbed slideout: which tab is showing. Leave out for the new-entry dialog. */ tab?: string; onClose: () => void; onOpen: (id: string) => void;
  /** When given, saving, posting or reversing an existing entry calls this (to read the list and the entry again) and the panel stays open; only the person closes it. */ onSaved?: () => Promise<void> | void;
}) {
  // Accounts that only sales and purchase documents may touch; the engine refuses manual entries to them, so do not offer them.
  const controlIds = new Set([settings.receivablesAccountId, settings.depositsAccountId, settings.payablesAccountId, settings.prepaymentsAccountId]);
  const canWrite = useCan()('entries.write');
  const posted = entry?.status === 'posted';
  const locked = posted || !canWrite;
  const [date, setDate] = useState(entry?.date ?? todayIso());
  const [memo, setMemo] = useState(entry?.memo ?? '');
  const [lines, setLines] = useState<DraftLine[]>(
    entry ? entry.lines.map((l) => ({ accountId: l.accountId, debit: l.debit === '0' ? '' : l.debit, credit: l.credit === '0' ? '' : l.credit, memo: l.memo })) : [blankLine(), blankLine()],
  );
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const [reverseDate, setReverseDate] = useState(entry?.date ?? todayIso()); // a correction belongs in the month of what it corrects
  const [memoOpen, setMemoOpen] = useState<ReadonlySet<number>>(new Set()); // lines whose memo row was opened with the note button (a line that has a memo always shows it)
  const [correcting, setCorrecting] = useState(false);
  const [reversal, setReversal] = useState<ReversalCheck | null>(null);

  const body = useMemo(() => ({
    date, memo,
    lines: lines.map((l) => ({ accountId: l.accountId, debit: l.debit.trim() || '0', credit: l.credit.trim() || '0', memo: l.memo })),
  }), [date, memo, lines]);

  // Old save errors no longer apply once the user edits anything.
  useEffect(() => { setIssues([]); setError(null); }, [body]);

  // Live totals come from the engine. The UI does no accounting math.
  useEffect(() => {
    if (locked) return;
    const t = setTimeout(() => { api<Preview>('POST', '/api/entries/preview', body).then(setPreview).catch(() => setPreview(null)); }, 250);
    return () => clearTimeout(t);
  }, [body, locked]);

  const setLine = (i: number, patch: Partial<DraftLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const issueFor = (path: string) => issues.find((x) => x.path === path)?.message;

  // The buttons mirror what the engine will accept, using the engine's own answers (never rules copied into the screen).
  const canSave = !!preview?.valid;
  const postBlock = !preview ? 'Checking the entry…' : !preview.valid ? 'Complete every line first' : !preview.balanced ? 'Debits and credits must be equal' : preview.periodClosed ? 'This date is in a closed period' : null;
  useEffect(() => {
    if (!posted || !canWrite || !entry) { setReversal(null); return; }
    const t = setTimeout(() => { api<ReversalCheck>('POST', `/api/entries/${entry.id}/reverse-check`, { date: reverseDate }).then(setReversal).catch(() => setReversal(null)); }, 150);
    return () => clearTimeout(t);
  }, [posted, canWrite, entry?.id, reverseDate]);
  const cannotReverse = !reversal || !reversal.ok;

  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError(null); setIssues([]);
    try { await action(); return true; }
    catch (e) {
      if (isConflict(e)) setConflict(e.message);
      else if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error');
      return false;
    } finally { setBusy(false); }
  }

  // The revision this draft had when it was opened here: a save made over someone else's change is refused rather than replacing it.
  const rev = useRef(entry?.rev ?? 0);
  const [conflict, setConflict] = useState<string | null>(null);
  const cf = useCreateFiles('journal_entry');
  // A draft saves itself: a moment after the last change, when the lines are complete, the engine keeps it (no button needed). The buttons still save and post at once.
  const baseline = useRef<string | null>(null); // the body the engine holds, as text
  const saving = useRef(false);
  const [autoFailed, setAutoFailed] = useState(false); // only then is the Save draft button offered
  useEffect(() => {
    if (!entry || locked || entry.status !== 'draft') return;
    const key = JSON.stringify(body);
    if (baseline.current === null) { baseline.current = key; return; }
    if (key === baseline.current || !preview?.valid || busy) return;
    const t = setTimeout(async () => {
      if (saving.current) return;
      saving.current = true;
      try {
        const saved = await api<Entry>('PUT', `/api/entries/${entry.id}`, { ...body, baseRev: rev.current });
        rev.current = saved.rev ?? rev.current; baseline.current = key; setAutoFailed(false); toast('Draft saved.');
        if (onSaved) await onSaved();
      } catch (e) { if (isConflict(e)) setConflict(e.message); else { setAutoFailed(true); toast(e instanceof Error ? `Draft not saved: ${e.message}` : 'Draft not saved.', 'err'); } }
      finally { saving.current = false; }
    }, 800);
    return () => clearTimeout(t);
  }, [body, preview, busy, entry?.id, entry?.status, locked]); // eslint-disable-line react-hooks/exhaustive-deps -- a change to the entry itself is handled by the effect that reads it
  // The panel stays open after a save: when the saved entry comes back (a new revision, or posted), show what the engine now holds and use its revision for the next save.
  useEffect(() => {
    if (!entry) return;
    if (entry.status === 'draft' && entry.rev === rev.current && baseline.current !== null) return; // that is the revision this panel itself just saved: what is on screen is current
    rev.current = entry.rev ?? 0;
    baseline.current = null;
    setDate(entry.date); setMemo(entry.memo);
    setLines(entry.lines.map((l) => ({ accountId: l.accountId, debit: l.debit === '0' ? '' : l.debit, credit: l.credit === '0' ? '' : l.credit, memo: l.memo })));
  }, [entry?.id, entry?.rev, entry?.status]);
  const save = async (andPost: boolean) => {
    setConflict(null);
    let kept = false;
    const ok = await run(async () => {
      const saved = entry
        ? await api<Entry>('PUT', `/api/entries/${entry.id}`, { ...body, baseRev: rev.current })
        : await api<Entry>('POST', '/api/entries', body);
      if (!entry && !await cf.afterSave(saved.id, andPost)) { kept = true; return; } // saved, but a file did not go: the dialog says so and keeps the draft
      if (andPost) await api<Entry>('POST', `/api/entries/${saved.id}/post`);
      baseline.current = null; setAutoFailed(false);
    });
    if (ok && !kept) { if (entry && onSaved) await onSaved(); else onClose(); }
  };
  const del = async () => { if (entry && await confirmBox('Delete this draft?') && await run(() => api('DELETE', `/api/entries/${entry.id}`))) onClose(); };
  const reverse = async () => {
    if (entry && await confirmBox(`Reverse entry ${entry.number} on ${fd(reverseDate)}? A new posted entry with debits and credits swapped will be added.`)
      && await run(() => api('POST', `/api/entries/${entry.id}/reverse`, { date: reverseDate }))) { setCorrecting(false); if (onSaved) await onSaved(); else onClose(); }
  };
  const reverseAndReenter = async () => {
    if (!entry) return;
    if (!await confirmBox(`Reverse entry ${entry.number} on ${fd(reverseDate)} and open a copy to correct?`)) return;
    let draftId = '';
    const ok = await run(async () => { draftId = (await api<{ draft: Entry }>('POST', `/api/entries/${entry.id}/reverse-and-reenter`, { date: reverseDate })).draft.id; });
    if (ok) onOpen(draftId);
  };

  /** Cells pasted from a spreadsheet: account (code or name), debit, credit, line memo. */
  const pasteLines = (row: number, col: number, data: string[][]) => setLines((ls) => {
    const out = [...ls];
    data.forEach((cells, r) => {
      const at = row + r;
      while (out.length <= at) out.push(blankLine());
      const l = { ...out[at] };
      cells.forEach((raw, k) => {
        const v = raw.trim();
        const c = col + k;
        if (c === 0) {
          const a = accounts.find((x) => !x.archived && !controlIds.has(x.id) && (x.code === v || x.name.toLowerCase() === v.toLowerCase() || `${x.code} · ${x.name}`.toLowerCase() === v.toLowerCase()));
          if (a) l.accountId = a.id;
        } else if (c === 1) { l.debit = pastedNumber(v); if (l.debit) l.credit = ''; }
        else if (c === 2) { l.credit = pastedNumber(v); if (l.credit) l.debit = ''; }
        else if (c === 3) l.memo = v.slice(0, 200);
      });
      out[at] = l;
    });
    return out;
  });

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !locked && !postBlock) { e.preventDefault(); void save(true); }
  };

  if (cf.kept) return <FilesNotAttached cf={cf} noun="journal entry" onOpen={(id) => onOpen(id)} finish={async (id, andPost) => { if (andPost) await api<Entry>('POST', `/api/entries/${id}/post`); onClose(); }} />;
  return (
    <div className="entryeditor" onKeyDown={onKey}>
      {entry && <SlideoutActions>
        {!locked && <>
          {postBlock && <span className="muted">{postBlock}</span>}
          {autoFailed && <button className="btn" disabled={busy || !canSave} title={canSave ? 'The draft could not be saved on its own: try again' : 'Complete every line first'} onClick={() => save(false)}>Save draft</button>}
          <button className="btn primary" disabled={busy || !!postBlock} title={postBlock ?? ''} onClick={() => save(true)}>Post entry</button>
          <button data-icon="trash" title="Delete draft" aria-label="Delete draft" className="btn danger" disabled={busy} onClick={del}>Delete draft</button>
        </>}
        {posted && (() => {
          const why = !canWrite ? 'Your role cannot correct entries' : entry.reversalOf ? 'This entry is itself a reversal, so it cannot be corrected' : entry.reversedBy !== null ? `This entry was reversed by entry ${entry.reversedBy}` : '';
          return <button className="btn primary" disabled={!!why} title={why} onClick={() => setCorrecting(true)}>Correct this entry</button>;
        })()}
      </SlideoutActions>}
      {!locked && !entry && (
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" disabled={busy} onClick={onClose}>Cancel</button><span className="spacer" />
          {postBlock && <span className="muted">{postBlock}</span>}
          <button className="btn" disabled={busy || !canSave} title={canSave ? '' : 'Complete every line first'} onClick={() => save(false)}>Save draft</button>
          <button className="btn primary" disabled={busy || !!postBlock} title={postBlock ?? ''} onClick={() => save(true)}>Post entry</button>
        </ModalActions>
      )}
      <div hidden={!!tab && tab !== 'details'}>
      {(!posted) && <p className="sub">{!canWrite ? 'You can look at this entry but your role cannot change it.' : 'Ctrl or Cmd + Enter saves and posts. Totals below are calculated by the engine.'}</p>}
      <Notify kind="err" message={error} />
      <WorkingHere record={entry && !posted ? `entries/${entry.id}` : null} />
      {conflict && <ConflictNotice message={conflict} label="Close and see their version" onLoad={onClose} />}
      {!locked && preview?.periodClosed && <div className="banner warn">This date is in a closed period. You can save a draft, but it cannot be posted until the period is reopened or the date is changed.</div>}
      <div className="card">
        <div className="grid2">
          <Field label="Date" error={issueFor('date')}>
            <DateInput value={date} disabled={locked} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <div><label className="f">Memo</label>
            <input placeholder="Memo (optional)" style={{ width: '100%' }} value={memo} maxLength={500} disabled={locked} onChange={(e) => setMemo(e.target.value)} /></div>
        </div>
      </div>
      <div className="card">
        <SortTable className="linegrid" style={{ ["--acts" as string]: !locked && lines.length > 2 ? "68px" : "28px" }}>
          <thead><tr><th style={{ width: '34%' }}>Account</th><th className="num">Debit</th><th className="num">Credit</th><th /><th>Line memo</th></tr></thead>
          <tbody onKeyDown={(e) => { if (!locked) gridEnter(e, () => setLines((ls) => [...ls, blankLine()])); }} onPaste={(e) => { if (!locked) gridPaste(e, pasteLines); }}>
            {lines.map((l, i) => (
              <tr key={i}>
                <td>
                  <Field bare error={issueFor(`lines.${i}.accountId`)}>
                    <Combobox value={l.accountId} disabled={locked} above placeholder="Choose account…" style={{ width: '100%' }} onChange={(v) => setLine(i, { accountId: v })}
                      options={accounts.filter((a) => (!a.archived || a.id === l.accountId) && (!controlIds.has(a.id) || a.id === l.accountId)).map((a) => ({ value: a.id, label: a.name, sub: formatCode(a.code), display: `${formatCode(a.code)} · ${a.name}` }))} />
                  </Field>
                </td>
                <td className="num"><Field bare error={issueFor(`lines.${i}.debit`)}>
                  <input placeholder="0.00" className="amt" inputMode="decimal" value={l.debit} disabled={locked}
                    onChange={(e) => setLine(i, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} />
                </Field></td>
                <td className="num"><Field bare error={issueFor(`lines.${i}.credit`)}>
                  <input placeholder="0.00" className="amt" inputMode="decimal" value={l.credit} disabled={locked}
                    onChange={(e) => setLine(i, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} />
                </Field></td>
                <td className="lineacts">{!locked && <button type="button" className={'notebtn' + (l.memo || memoOpen.has(i) ? ' on' : '')} aria-label={l.memo ? `Note of row ${i + 1}` : `${memoOpen.has(i) ? 'Hide' : 'Add'} the note of row ${i + 1}`} aria-expanded={memoOpen.has(i) || !!l.memo} disabled={!!l.memo} title={l.memo ? 'A line with a note always shows it' : 'Line memo'}
                  onClick={() => setMemoOpen((cur) => { const n = new Set(cur); if (n.has(i)) n.delete(i); else n.add(i); return n; })}>
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 2.5h10v8.5l-3 2.5H3z" /><path d="M10 13.5V11h3M5.5 6h5M5.5 8.5h3" /></svg></button>}{!locked && lines.length > 2 && <button data-icon="x" title="Remove line" className="btn" aria-label="Remove line" onClick={() => { setMemoOpen(new Set()); setLines((ls) => ls.filter((_, j) => j !== i)); }}>×</button>}</td>
                <td className={l.memo || memoOpen.has(i) || (locked && l.memo) ? undefined : 'memohide'}><input placeholder="Line memo (optional)" aria-label={`Line memo, row ${i + 1}`} style={{ width: '100%' }} value={l.memo} maxLength={200} disabled={locked} onChange={(e) => setLine(i, { memo: e.target.value })} /></td>
              </tr>
            ))}
          </tbody>
        </SortTable>
        {!locked && <div style={{ paddingTop: 10 }}><button data-icon="plus" title="Add line" aria-label="Add line" className="btn" onClick={() => setLines((ls) => [...ls, blankLine()])}>Add line</button></div>}
        <div className="totals">
          {locked && entry ? (<><span>Debits<b>{fmt(entry.totalDebit)}</b></span><span>Credits<b>{fmt(entry.totalCredit)}</b></span></>) :
            preview?.valid ? (<>
              <span>Debits<b>{fmt(preview.totalDebit!)}</b></span><span>Credits<b>{fmt(preview.totalCredit!)}</b></span>
              <span style={{ color: preview.balanced ? 'var(--ok)' : 'var(--bad)' }}>{preview.balanced ? 'Balanced' : `Out of balance by ${fmt(preview.difference!.replace('-', ''))}`}</span>
            </>) : <span className="muted">Fill in the lines to see totals{preview?.issues[0] ? ` — ${preview.issues[0].message}` : ''}</span>}
        </div>
      </div>
      {!!entry?.onStatements?.length && <details style={{ marginTop: 16 }}>
        <summary>On your statements ({entry.onStatements.length})</summary>
        <SortTable style={{ marginTop: 8 }}><thead><tr><th>Date</th><th>Statement</th><th className="num">Amount</th></tr></thead><tbody>
          {entry.onStatements.map((l) => <tr key={l.lineId}><td style={{ whiteSpace: 'nowrap' }}>{fd(l.date)}</td><td><div>{l.description}</div><div className="muted">{l.account} · {l.filename}</div></td><td className="num" style={{ whiteSpace: 'nowrap' }}>{fmt(l.amount)}</td></tr>)}
        </tbody></SortTable></details>}
      {!locked && !entry && canWrite && <CreateFilesField cf={cf} />}
      {posted && entry?.reversedBy !== null && entry?.reversedBy !== undefined && <div className="banner warn" style={{ marginTop: 16 }}>This entry was reversed by entry {entry.reversedBy}.</div>}
      </div>
      {correcting && posted && canWrite && entry && !entry.reversalOf && entry.reversedBy === null && (
        <Modal title="Correct this entry" onClose={() => setCorrecting(false)} dismissible={false}>
          <p className="muted" style={{ marginTop: 0 }}>Posted entries are never edited. A reversing entry cancels this one, and you can enter the corrected version. It is dated the same as this entry, so the correction stays in the same month; pick another date only if that month is closed.</p>
          <label className="f">Date of the reversal</label>
          <Field bare error={reversal && !reversal.ok ? reversal.message : undefined}><DateInput value={reverseDate} onChange={(e) => setReverseDate(e.target.value)} /></Field>
          <ModalActions>
            <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={() => setCorrecting(false)}>Cancel</button><span className="spacer" />
            <button className="btn danger" disabled={busy || cannotReverse} onClick={reverse}>Reverse only</button>
            <button className="btn primary" disabled={busy || cannotReverse} onClick={reverseAndReenter}>Reverse and re-enter</button>
          </ModalActions>
        </Modal>
      )}
      {entry && <div hidden={tab !== 'files'}><Attachments kind="journal_entry" id={entry.id} perm="entries.write" bare /></div>}
      {entry && <div hidden={tab !== 'history'}><EntryHistory id={entry.id} /></div>}
    </div>
  );
}

// ---------------------------------------------------------------- Accounts

/** A name that is almost always income or expense, given as an asset or liability: its entries would stay out of the income statement. Advisory only. */
function suspectKind(type: string, name: string): 'income' | 'expense' | null {
  if (type !== 'asset' && type !== 'liability') return null;
  if (/\b(payable|receivable|prepaid|accrued|deferred|deposit|loan)\b/i.test(name)) return null; // balance-sheet uses of the same words
  if (/\b(wages?|salar(?:y|ies)|payroll|rent|utilit(?:y|ies)|expenses?|fees?|cost of)\b/i.test(name)) return 'expense';
  if (/\b(interest|revenue|income|sales)\b/i.test(name)) return 'income';
  return null;
}

/** One account: its code and name save themselves a moment after typing; the cash-flow class, archive and delete are right here too. */
function AccountDetail({ account: a, onChanged, onClosed }: { account: Account; onChanged: () => void; onClosed: () => void }) {
  const w = useCan()('accounts.write');
  const [code, setCode] = useState(a.code);
  const [name, setName] = useState(a.name);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const saved = useRef(JSON.stringify({ code: a.code, name: a.name }));
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  const fail = (e: unknown) => { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); };
  const act = async (fn: () => Promise<unknown>, after?: () => void) => { setError(null); setIssues([]); try { await fn(); onChanged(); after?.(); } catch (e) { fail(e); } };
  useEffect(() => {
    if (!w || !code.trim() || !name.trim()) return;
    const body = { code, name }, json = JSON.stringify(body);
    if (json === saved.current) return;
    const t = setTimeout(async () => {
      setError(null); setIssues([]);
      try { await api('PUT', `/api/accounts/${a.id}`, body); saved.current = json; toast('Account saved.'); onChanged(); } catch (e) { fail(e); }
    }, 700);
    return () => clearTimeout(t);
  }, [code, name]);
  return (
    <>
      <Notify kind="err" message={error} />
      <SlideoutActions>
        <button data-icon="trash" aria-label="Delete" className="btn danger" disabled={!w || a.hasHistory || a.isRetainedEarnings}
          title={a.isRetainedEarnings ? 'This is the retained earnings account. Choose another in Settings first.' : a.hasHistory ? 'An account with transactions cannot be deleted. Archive it once its balance is zero.' : ''} onClick={async () => { if (await confirmBox(`Delete account ${a.code} ${a.name}?`)) void act(() => api('DELETE', `/api/accounts/${a.id}`), onClosed); }}>Delete</button>
        {a.archived
          ? <button data-icon="restore" title="Restore" aria-label="Restore" className="btn" disabled={!w} onClick={() => act(() => api('POST', `/api/accounts/${a.id}/unarchive`))}>Restore</button>
          : <button data-icon="archive" aria-label="Archive" className="btn" disabled={!w || a.isRetainedEarnings || a.hasBalance}
              title={a.isRetainedEarnings ? 'This is the retained earnings account. Choose another in Settings first.' : a.hasBalance ? 'The balance must be zero before archiving' : ''}
              onClick={() => act(() => api('POST', `/api/accounts/${a.id}/archive`))}>Archive</button>}
      </SlideoutActions>
      {a.archived && <div className="banner warn">This account is archived. Restore it to use it again.</div>}
      <div className="grid2">
        <div><label className="f">Code</label><Field bare error={iss('code')}><AccountCodeInput placeholder="####-####" aria-label="Code" style={{ width: 140 }} value={code} disabled={!w} onChange={setCode} /></Field></div>
        <div><label className="f">Name</label><Field bare error={iss('name')}><input placeholder="Name" style={{ width: '100%' }} value={name} disabled={!w} onChange={(e) => setName(e.target.value)} /></Field></div>
        <div><label className="f">Type</label><div>{a.type}</div><div className="muted" style={{ fontSize: 12 }}>Fixed once there is history.</div></div>
        <div><label className="f">Cash flow</label>
          {a.cashFlow === null ? <span className="muted">—</span> : (
            <Combobox value={a.cashFlow} disabled={!w || a.isControl} title={a.isControl ? 'Receivables, deposits, payables and vendor prepayments are always operating' : 'Where its movements appear on the cash flow statement'}
              onChange={(v) => act(() => api('PUT', `/api/accounts/${a.id}/cash-flow`, { cashFlow: v }))}>
              {(a.type === 'asset' ? ['cash', 'operating', 'investing'] : a.type === 'liability' ? ['operating', 'financing'] : ['financing']).map((c) => <option key={c}>{c}</option>)}
            </Combobox>)}</div>
        {(a.type === 'revenue' || a.type === 'expense') && (
          <div style={{ gridColumn: '1 / -1' }}><label className="f">Tax category</label>
            <Combobox value={a.taxCategory ?? ''} disabled={!w} title="Where this account belongs on a tax return. The tax-year report groups by it; an account with none is listed on its own."
              onChange={(v) => act(() => api('PUT', `/api/accounts/${a.id}/tax-category`, { taxCategory: v }))}
              options={[{ value: '', label: 'No category yet' }, ...TAX_CATEGORIES.filter((c) => (c.types as string[]).includes(a.type)).map((c) => ({ value: c.key, label: c.label, group: TAX_GROUPS.find((g) => g.group === c.group)?.label }))]} />
          </div>)}
      </div>
      <p className="muted" style={{ marginBottom: 0 }}>{a.archived ? 'Archived' : a.hasHistory ? 'In use' : 'Unused'} · Changes to the code and name are saved automatically.</p>
    </>
  );
}
function Accounts({ accounts, onChanged, create, onExit }: { accounts: Account[]; onChanged: () => void; create?: boolean; onExit?: () => void }) {
  const w = useCan()('accounts.write');
  const [form, setForm] = useState({ code: '', name: '', type: '', bank: false });
  // the code follows the name and the type (next free code in the block, beside its family) until the person types a code of their own
  const offered = useRef('');
  const autoType = useRef('');
  const typePicked = useRef(false); // once the person chooses the type themselves, a typed code no longer changes it
  const edit = (patch: Partial<typeof form>) => setForm((cur) => {
    const f = { ...cur, ...patch };
    if ('code' in patch && !typePicked.current) { const t = typeForCode(f.code); if (t) { f.type = t; autoType.current = t; } }
    if (!('code' in patch) && (cur.code === '' || cur.code === offered.current)) {
      // a type this dialog filled in itself is not the person's choice: it is worked out again from the name
      const auto = !typePicked.current && (f.type === '' || f.type === autoType.current);
      const c = suggestCode(f.name, auto ? '' : f.type, accounts);
      if (c) { f.code = c; offered.current = c; if (auto) { f.type = typeForCode(c) ?? ''; autoType.current = f.type; } }
      else if (auto) { f.code = ''; offered.current = ''; f.type = ''; autoType.current = ''; }
    }
    return f;
  });
  const [adding, setAdding] = useState(!!create);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  useOverlayExit({ onExit }, adding || open);
  const [filter, setFilter] = useSavedFilter<AccountFilter>('accounts', NO_FILTER);
  const [filtering, setFiltering] = useState(false);
  const [renumbering, setRenumbering] = useState(false);
  const owner = useCan()('users.manage');
  const fail = (e: unknown) => { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); };
  const add = async () => {
    setError(null); setIssues([]);
    if (!form.type) { setIssues([{ path: 'type', message: 'Choose a type' }]); return; }
    try { await api('POST', '/api/accounts', { code: form.code, name: form.name, type: form.type, ...(form.type === 'asset' && form.bank ? { cashFlow: 'cash' } : {}) }); setForm({ code: '', name: '', type: '', bank: false }); offered.current = ''; autoType.current = ''; typePicked.current = false; setAdding(false); onChanged(); } catch (e) { fail(e); }
  };
  const act = async (fn: () => Promise<unknown>) => { setError(null); setIssues([]); try { await fn(); onChanged(); } catch (e) { fail(e); } };
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  // As the code is typed: the same warning the import's Add account gives (the engine still checks it when the account is made).
  const codeTaken = form.code.trim() !== '' && accounts.some((a) => a.code === form.code.trim());
  const codeProblem = codeTaken ? `Code ${formatCode(form.code.trim())} is already used by another account` : undefined;
  const [q, setQ] = useSearch();
  const shown = accounts.filter((a) => passesFilter(a, filter) && matches(q, a.code, a.name, a.type));
  const nf = filterCount(filter);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set()); // groups opened with the chevron; every group starts collapsed
  const byCode = useMemo(() => [...shown].sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true })), [shown]);
  const columns: Column<Account>[] = [
    { key: 'chev', label: 'Group', className: 'chevcol', style: { position: 'sticky', left: 0, zIndex: 2, width: 32, minWidth: 32, padding: '0 4px', background: 'var(--panel)' },
      cell: (a) => {
        const g = groupKey(a.code); const n = g && isHeaderCode(a.code) ? grouped.items.get(g) : undefined;
        if (!g || !n) return null;
        const isOpen = grouped.all || openGroups.has(g);
        return <button type="button" className="chevbtn" aria-expanded={isOpen} aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${a.name} (${n} ${n === 1 ? 'account' : 'accounts'})`} disabled={grouped.all}
          onClick={(ev) => { ev.stopPropagation(); setOpenGroups((cur) => { const next = new Set(cur); if (next.has(g)) next.delete(g); else next.add(g); return next; }); }}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: isOpen ? 'rotate(90deg)' : undefined, transition: 'transform .12s' }}><path d="M4 2l4 4-4 4" /></svg>
        </button>;
      } },
    { key: 'code', header: 'Code', sort: 'text', value: (a) => a.code, style: { whiteSpace: 'nowrap' }, cell: (a) => { const g = groupKey(a.code); return <span style={{ paddingLeft: g && !isHeaderCode(a.code) && grouped.items.has(g) ? 20 : 0 }}>{formatCode(a.code)}</span>; } },
    { key: 'name', header: 'Name', sort: 'text', value: (a) => a.name, cell: (a) => { const g = groupKey(a.code); const inGroup = !!g && grouped.items.has(g); return <span style={{ paddingLeft: inGroup && !isHeaderCode(a.code) ? 24 : 0, fontWeight: inGroup && isHeaderCode(a.code) ? 600 : undefined }}>{a.name}</span>; } },
    { key: 'type', header: 'Type', sort: 'text', value: (a) => a.type, cell: (a) => a.type },
    { key: 'cashFlow', header: 'Cash flow', cell: (a) => a.cashFlow === null ? <span className="muted">—</span> : a.cashFlow },
    { key: 'tax', header: 'Tax category', cell: (a) => a.type !== 'revenue' && a.type !== 'expense' ? <span className="muted">—</span> : a.taxCategory ? a.taxCategory : <span className="muted">not set</span> },
    { key: 'status', header: 'Status', cell: (a) => a.archived ? <span className="chip draft">archived</span> : a.hasHistory ? <span className="muted">in use</span> : <span className="muted">unused</span> },
  ];
  const table = useDataTable(byCode, columns);
  const searching = q.trim() !== '' || nf > 0 || table.sort !== null; // a search, a filter or another sort order shows every matching account, flat
  const grouped = { ...groupRows(table.rows, openGroups, searching), all: searching, items: groupRows(byCode, openGroups, true).items };
  const frame = useRef<HTMLDivElement>(null);
  useFit(frame);
  // Selecting like files, as on the Journal: click selects one (and opens it), Ctrl/Cmd-click adds or removes one, Shift-click takes the range from the last click.
  const [sel, setSel] = useState<string[]>([]);
  const anchor = useRef<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  // only rows on screen stay selected, so nothing is deleted that cannot be seen (searched away, filtered out or folded into its group)
  const visibleKey = grouped.rows.map((a) => a.id).join();
  useEffect(() => { setSel((cur) => { const ok = new Set(grouped.rows.map((a) => a.id)); const next = cur.filter((id) => ok.has(id)); return next.length === cur.length ? cur : next; }); }, [visibleKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (sel.length === 0) return;
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && !document.querySelector('dialog[open]')) setSel([]); };
    window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc);
  }, [sel.length]);
  const pick = (ev: React.MouseEvent, a: Account) => {
    const ids = grouped.rows.map((x) => x.id);
    if (ev.shiftKey && anchor.current && ids.includes(anchor.current)) {
      const [from, to] = [ids.indexOf(anchor.current), ids.indexOf(a.id)].sort((x, y) => x - y) as [number, number];
      const range = ids.slice(from, to + 1);
      setSel((cur) => (ev.ctrlKey || ev.metaKey ? [...new Set([...cur, ...range])] : range));
      setOpen(null); return;
    }
    anchor.current = a.id;
    if (ev.ctrlKey || ev.metaKey) { setSel((cur) => (cur.includes(a.id) ? cur.filter((x) => x !== a.id) : [...cur, a.id])); setOpen(null); return; }
    setSel([a.id]); setOpen(a.id);
  };
  const chosen = accounts.filter((a) => sel.includes(a.id));
  const removeChosen = async () => {
    const can = chosen.filter((a) => !a.hasHistory && !a.isRetainedEarnings);
    const kept = chosen.length - can.length;
    const why = kept ? ` ${kept} selected ${kept === 1 ? 'account has transactions or holds retained earnings and stays' : 'accounts have transactions or hold retained earnings and stay'}.` : '';
    if (can.length === 0) { setError(`Nothing can be deleted.${why}`); return; }
    if (!await confirmBox(`Delete ${can.length} ${can.length === 1 ? 'account' : 'accounts'}?${why}`)) return;
    setDeleting(true); setError(null);
    const failed: string[] = [];
    for (const a of can) {
      try { await api('DELETE', `/api/accounts/${a.id}`); } catch (e) { failed.push(`${formatCode(a.code)} ${a.name}: ${e instanceof Error ? e.message : 'could not be deleted'}`); }
    }
    const done = can.length - failed.length;
    if (done) toast(`Deleted ${done} ${done === 1 ? 'account' : 'accounts'}.`);
    if (failed.length) setError(`Not deleted: ${failed.join(' · ')}`);
    setSel([]); setOpen(null); setDeleting(false); onChanged();
  };
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column' }}>
      <h1 className="sronly">Accounts</h1>
      <ListBar query={q} onQuery={setQ} what="accounts" lead={<FilterButton count={nf} open={filtering} onClick={() => setFiltering(!filtering)} />} tip="Accounts with transactions can be archived (once their balance is zero) but never deleted. The type is fixed once there is history.">
        {w && <button type="button" className="btn" disabled={chosen.length === 0 || deleting} title={chosen.length === 0 ? 'Select accounts first: click, Ctrl-click to add one, Shift-click for a range' : ''}
          onClick={() => void removeChosen()}>Delete{chosen.length > 0 ? ` (${chosen.length})` : ''}</button>}
        {owner && <button type="button" className="btn" onClick={() => setRenumbering(true)}>Renumber accounts…</button>}
      </ListBar>
      <Notify kind="err" message={error} />
      {filtering && <AccountFilters filter={filter} onChange={setFilter} onClose={() => setFiltering(false)} />}
      {renumbering && <RenumberAccounts onClose={() => setRenumbering(false)} onDone={onChanged} />}
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
        <DataTable table={{ ...table, rows: grouped.rows }} rowKey={(a) => a.id} empty={<>Nothing matches “{q.trim()}”.</>} multiselectable isSelected={(a) => open === a.id || sel.includes(a.id)} onRowClick={pick}
          rowProps={(a) => ({ className: isHeaderCode(a.code) && grouped.items.has(groupKey(a.code)!) ? 'grouphead' : undefined, onMouseDown: (ev) => { if (ev.shiftKey) ev.preventDefault(); } })} />
      </div>
      {open && accounts.find((x) => x.id === open) && (
        <Slideout title={`${accounts.find((x) => x.id === open)!.code} · ${accounts.find((x) => x.id === open)!.name}`} onClose={() => setOpen(null)}
          tabs={[{ id: 'details', label: 'Details' }]} tab="details" onTab={() => undefined}>
          <AccountDetail key={open} account={accounts.find((x) => x.id === open)!} onChanged={onChanged} onClosed={() => setOpen(null)} />
        </Slideout>
      )}
      {w && adding && (
        <Modal title="New account" dismissible={false} onClose={() => { setAdding(false); setIssues([]); }}>
          <p className="sub" style={{ marginTop: 0 }}>Accounts are where every transaction is recorded. Pick the type carefully: it cannot be changed once the account has history.</p>
          <form id="new-account-form" onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
              <div style={{ width: 140 }}><label className="f">Code</label>
                <Field bare error={codeProblem ?? iss('code')}><AccountCodeInput placeholder="####-####" aria-label="Code" autoFocus value={form.code} onChange={(v) => edit({ code: v })} style={{ width: '100%' }} /></Field></div>
              <div style={{ flex: 1, minWidth: 0 }}><label className="f">Name</label>
                <Field bare error={iss('name')}><GroupNameInput placeholder="Name" accounts={accounts} value={form.name} onChange={(v) => edit({ name: v })} /></Field></div>
              <div><label className="f">Type</label>
                <Field bare error={iss('type')}><Combobox value={form.type} onChange={(v) => { typePicked.current = true; edit({ type: v }); }}>
                  <option value="" disabled>Choose…</option>
                  {['asset', 'liability', 'equity', 'revenue', 'expense'].map((t) => <option key={t} value={t}>{t.charAt(0).toUpperCase() + t.slice(1)}</option>)}
                </Combobox></Field></div>
            </div>
            {form.type === 'asset' && <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 }}><input type="checkbox" checked={form.bank} onChange={(e) => setForm({ ...form, bank: e.target.checked })} /> This is a bank or cash account <span className="muted" style={{ fontSize: 12 }}>(counts toward Cash &amp; Bank)</span></label>}
            {suspectKind(form.type, form.name) && <div className="banner warn" style={{ marginTop: 12 }}>“{form.name.trim()}” sounds like an {suspectKind(form.type, form.name)} account. Entries against {form.type === 'asset' ? 'an' : 'a'} {form.type} account will not show up in {suspectKind(form.type, form.name) === 'income' ? 'revenue' : 'expenses'} on the dashboard or income statement. Choose {suspectKind(form.type, form.name) === 'income' ? 'Revenue' : 'Expense'} if that is what you mean; the type cannot be changed later.</div>}
            {!form.type && <p className="muted" style={{ fontSize: 12, margin: '10px 0 0' }}>Bank and cash accounts are assets. A credit card is a liability.</p>}
            <ModalActions>
              <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={() => { setAdding(false); setIssues([]); }}>Cancel</button><span className="spacer" />
              <button type="submit" form="new-account-form" className="btn primary" disabled={codeTaken}>Create account</button>
            </ModalActions>
          </form>
        </Modal>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Reports

type ReportTab = 'home' | 'tb' | 'is' | 'bs' | 'cf' | 'eq' | 'tax' | 'taxyear' | 'gl' | 'ar' | 'ap';

/** Loads a report from the engine whenever its query changes. */
function useReport<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) { setData(null); return; }
    let live = true;
    api<T>('GET', path).then((d) => { if (live) { setData(d); setError(null); } }).catch((e) => { if (live) { setError(e instanceof Error ? e.message : 'Failed'); setData(null); } });
    return () => { live = false; };
  }, [path, tick]);
  return { data, error, refresh: () => setTick((t) => t + 1) };
}
const qs = (o: Record<string, string | undefined>) => {
  const p = Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&');
  return p ? '?' + p : '';
};

const REPORT_SECTIONS: { title: string; items: [ReportTab, string, string][] }[] = [
  { title: 'Financial statements', items: [
    ['is', 'Income statement', 'Revenue and expenses for a period, on the accrual or the cash basis.'],
    ['bs', 'Balance sheet', 'What the company owns, owes and is worth on a date.'],
    ['cf', 'Cash flow', 'Where cash came from and where it went: operating, investing and financing.'],
    ['eq', 'Equity statement', 'How the owners\' equity changed over a period.'],
  ] },
  { title: 'Ledgers', items: [
    ['tb', 'Trial balance', 'Every account\'s balance, with debits and credits side by side.'],
    ['gl', 'General ledger', 'Every posted line of one account, in order, with a running balance.'],
  ] },
  { title: 'Receivables and payables', items: [
    ['ar', 'Receivables aging', 'What customers owe, by how long it has been due.'],
    ['ap', 'Payables aging', 'What the company owes vendors, by how long it has been due.'],
  ] },
  { title: 'Tax', items: [
    ['tax', 'Sales tax', 'Taxable sales and tax charged by rate, net of credit memos, proven against the tax accounts.'],
    ['taxyear', 'Tax year', 'Income and deductible expenses by tax category across every open company, with the entries and documents behind each figure.'],
  ] },
];
const REPORTS: [ReportTab, string][] = REPORT_SECTIONS.flatMap((s) => s.items.map(([r, t]): [ReportTab, string] => [r, t]));

/** One report at a time; the menu or the landing page chooses which. */
/** One account's entries behind a figure on a report, with the figure itself so the entries can prove they add up to it. */
type LedgerQuery = { accountId: string; from?: string; to?: string; preClosing?: boolean; basis?: 'cash'; kind: 'activity' | 'balance'; expected: string };
type LedgerCtx = { open: (entryId: string) => void; selected: string | null };
type DrillRow = { accountId: string; code: string; name: string; amount: string };
type Expand = { has: (id: string) => boolean; toggle: (id: string) => void };
type Ledger = { ctx: LedgerCtx; expand: Expand; what: string; query: (r: DrillRow) => LedgerQuery };
const useExpand = (): Expand => {
  const [open, setOpen] = useState<Set<string>>(new Set());
  return { has: (id) => open.has(id), toggle: (id) => setOpen((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; }) };
};

function Reports({ report: tab, fmt, accounts, settings, go }: { report: ReportTab; fmt: (v: string) => string; accounts: Account[]; settings: Settings; go: (t: string, p?: unknown) => void }) {
  // the entry opened from a drill-down shows in a slide-out over the report, so the report and what was expanded stay where they are
  const [entries, setEntries] = useState<Entry[]>([]);
  const [openEntry, setOpenEntry] = useState<string | null>(null);
  const loadEntries = useCallback(async () => { try { setEntries(await api<Entry[]>('GET', '/api/entries')); } catch { /* the report itself still shows */ } }, []);
  useEffect(() => { if (openEntry) void loadEntries(); }, [openEntry, loadEntries]);
  const entry = entries.find((e) => e.id === openEntry);
  const ctx: LedgerCtx = { open: setOpenEntry, selected: openEntry };
  if (tab === 'home') {
    return (
      <>
        <h1 className="sronly">Reports</h1>
        <p className="sub">Only posted entries are included. Drafts never appear in reports. Every figure is calculated by the engine.</p>
        {REPORT_SECTIONS.map((sec) => (
          <section key={sec.title} className="reportsec" aria-label={sec.title}>
            <h2>{sec.title}</h2>
            <div className="reportcards">
              {sec.items.map(([r, title, text]) => (
                <button key={r} className="reportcard" onClick={() => go('reports', { report: r })}>
                  <b>{title}</b><span className="muted">{text}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </>
    );
  }
  return (
    <div className="reports">
      <h1 className="sronly">{REPORTS.find(([r]) => r === tab)?.[1] ?? 'Reports'}</h1>
      <p className="sub">Only posted entries are included. Drafts never appear in reports. Every figure is calculated by the engine.</p>
      {tab === 'is' && <IncomeStatementView fmt={fmt} ctx={ctx} />}
      {tab === 'bs' && <BalanceSheetView fmt={fmt} ctx={ctx} />}
      {tab === 'cf' && <CashFlowView fmt={fmt} />}
      {tab === 'eq' && <EquityStatementView fmt={fmt} />}
      {tab === 'tax' && <SalesTaxView fmt={fmt} />}
      {tab === 'taxyear' && <TaxYearView fmt={fmt} />}
      {tab === 'tb' && <TrialBalanceView fmt={fmt} ctx={ctx} />}
      {tab === 'gl' && <GeneralLedgerView fmt={fmt} accounts={accounts} />}
      {tab === 'ar' && <AgingView fmt={fmt} />}
      {tab === 'ap' && <ApAgingView fmt={fmt} />}
      {openEntry && <EntrySlideout tone={entry?.status === 'draft' ? 'draft' : entry?.status === 'posted' ? (entry.reversalOf ? 'reversal' : 'posted') : undefined}
        title={entry ? `${entry.status === 'posted' ? 'Posted' : 'Draft'} - ${entry.memo || '(no memo)'}` : 'Journal entry'} onClose={() => setOpenEntry(null)}>
        {(tab) => entry ? <EntryEditor key={openEntry} tab={tab} accounts={accounts} settings={settings} fmt={fmt} entry={entry}
          onClose={() => { setOpenEntry(null); void loadEntries(); }} onOpen={async (id) => { await loadEntries(); setOpenEntry(id); }} /> : <span className="muted">Loading…</span>}
      </EntrySlideout>}
    </div>
  );
}

const Err = ({ msg }: { msg: string | null }) => <Notify kind="err" message={msg} />;
/** An account name that opens and closes the entries behind its figure, right under the row. */

/** The entries of one account over the dates a report covers, shown inside the report. They come to the figure that was clicked, and the line below says so. */
function InlineLedger({ q, ledger, fmt }: { q: LedgerQuery; ledger: Ledger; fmt: (v: string) => string }) {
  const { data, error } = useReport<GeneralLedger>('/api/reports/general-ledger' + qs({ accountId: q.accountId, from: q.from, to: q.to, preClosing: q.preClosing ? '1' : undefined, basis: q.basis }));
  const acc = data?.accounts[0];
  if (error) return <Err msg={error} />;
  if (!acc) return <span className="muted">Loading…</span>;
  const ours = q.kind === 'activity' ? acc.activity : acc.closingBalance;
  return (
    <>
      <SortTable>
        <thead><tr><th>Date</th><th>No.</th><th>Memo</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
        <tbody>
          {q.kind === 'balance' && <tr><td colSpan={5} className="muted">Opening balance</td><td className="num">{fmt(acc.openingBalance)}</td></tr>}
          {acc.lines.map((l, i) => (
            <tr key={i} className={l.entryId ? 'click' + (ledger.ctx.selected === l.entryId ? ' selected' : '') : undefined} aria-selected={l.entryId ? ledger.ctx.selected === l.entryId : undefined} onClick={l.entryId ? () => ledger.ctx.open(l.entryId!) : undefined}>
              <td>{fd(l.date)}</td><td>{l.entryNumber || ''}</td><td>{l.lineMemo || l.memo}{l.source === 'year_end_close' && <> <span className="chip draft">year-end close</span></>}{l.source === 'cash_settlement' && <> <span className="chip draft">cash basis</span></>}{l.source === 'cash_basis_adjustment' && <> <span className="chip draft">cash basis</span></>}</td>
              <td className="num">{l.debit === '0' ? '' : fmt(l.debit)}</td><td className="num">{l.credit === '0' ? '' : fmt(l.credit)}</td><td className="num">{fmt(l.balance)}</td></tr>
          ))}
          {acc.lines.length === 0 && <tr><td colSpan={6} className="muted">No entries in this period.</td></tr>}
        </tbody>
      </SortTable>
      <p style={{ margin: '8px 0 0' }}>{ours === q.expected
        ? <><span className="chip posted">matches</span> <span className="muted">These entries come to {fmt(ours)}, the figure above.</span></>
        : <><span className="chip rev">differs</span> <span className="muted">The {ledger.what} shows {fmt(q.expected)} but these entries come to {fmt(ours)}.</span></>}</p>
    </>
  );
}

const section = ({ title, rows, total, totalLabel, fmt, ledger, fold }: { title: string; rows: DrillRow[]; total?: string; totalLabel?: string; fmt: (v: string) => string; ledger?: Ledger; fold?: { closed: boolean; toggle: () => void } }) => (
  <>
    {/* folded, the heading carries the total, so the figure does not disappear with its rows */}
    <tr><td colSpan={2} style={{ paddingTop: 14 }}>{fold ? <RowToggle open={!fold.closed} onClick={fold.toggle}><b>{title}</b></RowToggle> : <b>{title}</b>}</td><td className="num" style={{ paddingTop: 14 }}>{fold?.closed && total !== undefined && <b>{fmt(total)}</b>}</td></tr>
    {!fold?.closed && <>
    {rows.length === 0 && <tr><td colSpan={3} className="muted">None</td></tr>}
    {rows.map((r) => {
      const can = !!ledger && r.accountId !== 'unclosed' && r.accountId !== 'timing';
      const open = can && ledger!.expand.has(r.accountId);
      return (
        <Fragment key={r.accountId}>
          <tr><td style={{ width: 70 }}>{r.code}</td><td>{can ? <RowToggle open={open} onClick={() => ledger!.expand.toggle(r.accountId)}>{r.name}</RowToggle> : r.name}</td><td className="num">{fmt(r.amount)}</td></tr>
          {open && <tr><td /><td colSpan={2} className="inline-ledger"><InlineLedger q={ledger!.query(r)} ledger={ledger!} fmt={fmt} /></td></tr>}
        </Fragment>
      );
    })}
    {total !== undefined && <tr><td /><td><b>{totalLabel ?? `Total ${title.toLowerCase()}`}</b></td><td className="num"><b>{fmt(total)}</b></td></tr>}
    </>}
  </>
);

function IncomeStatementView({ fmt, ctx }: { fmt: (v: string) => string; ctx: LedgerCtx }) {
  const [r, setR] = useState<{ from?: string; to?: string; basis?: string }>({});
  const expand = useExpand();
  const unfolded = useExpand(); // the sections opened with their chevron; both start closed, showing their totals
  const fold = (key: string) => ({ closed: !unfolded.has(key), toggle: () => unfolded.toggle(key) });
  const { data, error, refresh } = useReport<IncomeStatement>('/api/reports/income-statement' + qs(r));
  const cash = r.basis === 'cash';
  // closing entries are left out, as the statement leaves them out; on the cash basis the entries are the ones that count (manual entries and each payment's share), and they come to the figure too
  const ledger: Ledger | undefined = !data ? undefined : { ctx, expand, what: cash ? 'cash-basis income statement' : 'income statement', query: (row) => ({ accountId: row.accountId, from: data.from, to: data.to, preClosing: true, basis: cash ? 'cash' : undefined, kind: 'activity', expected: row.amount }) };
  return (
    <FitCard>
      <div className="row">
        <b>Income statement</b>
        <div className="tabs" role="tablist" aria-label="Basis">
          <button type="button" role="tab" aria-selected={!cash} className={!cash ? 'on' : ''} onClick={() => setR({ ...r, basis: undefined })}>Accrual</button>
          <button type="button" role="tab" aria-selected={cash} className={cash ? 'on' : ''} onClick={() => setR({ ...r, basis: 'cash' })}>Cash basis</button>
        </div>
        {cash && <span className="chip draft" title="Cash basis is a management view. It is not generally accepted accounting principles (GAAP).">Not GAAP</span>}
        <span className="spacer" />
        <label className="muted">From <DateInput value={r.from ?? data?.from ?? ''} onChange={(e) => setR({ ...r, from: e.target.value })} /></label>
        <label className="muted">To <DateInput value={r.to ?? data?.to ?? ''} onChange={(e) => setR({ ...r, to: e.target.value })} /></label>
        <button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={refresh}>Refresh</button>
      </div>
      <Err msg={error} />
      {data && <div className="scrolltable"><SortTable><thead><tr><th style={{ width: 70 }}>Code</th><th>Account</th><th className="num">Amount</th></tr></thead><tbody>
        {section({ title: 'Revenue', rows: data.revenue, total: data.totalRevenue, fmt, ledger, fold: fold('revenue') })}
        {section({ title: 'Expenses', rows: data.expenses, total: data.totalExpenses, fmt, ledger, fold: fold('expenses') })}
        <tr><td colSpan={3}><hr style={{ border: 0, borderTop: '1px solid var(--line)' }} /></td></tr>
        <tr><td /><td><b>{data.netIncome.startsWith('-') ? 'Net loss' : 'Net income'}</b></td><td className="num"><b>{fmt(data.netIncome)}</b></td></tr>
      </tbody></SortTable></div>}
      {cash && data?.bridge && (
        <div style={{ marginTop: 14 }}>
          <b>What changed from the accrual figures</b>
          <p className="muted" style={{ margin: '4px 0 6px' }}>Cash basis counts revenue and expenses when money moves. Net income is {data.timingDifference && !data.timingDifference.startsWith('-') && data.timingDifference !== '0' ? `${fmt(data.timingDifference)} higher` : data.timingDifference === '0' ? 'the same' : `${fmt(data.timingDifference!.slice(1))} lower`} than the accrual figure of {fmt(data.accrualNetIncome!)}.</p>
          {data.bridge.length > 0 && <SortTable><thead><tr><th>Account</th><th className="num">Accrual</th><th className="num">Cash basis</th><th className="num">Difference</th></tr></thead>
            <tbody>{data.bridge.map((b) => <tr key={b.accountId}><td>{b.code} · {b.name}</td><td className="num">{fmt(b.accrual)}</td><td className="num">{fmt(b.cash)}</td><td className="num">{fmt(b.difference)}</td></tr>)}</tbody></SortTable>}
        </div>
      )}
      <p className="muted" style={{ marginBottom: 0 }}>Year-end closing entries are not included, so a closed year still shows its full results.
        {cash && ' Cash basis recognises each payment in proportion to what it settles (tax is never revenue). Money held as a deposit or prepayment counts only once it is applied. Manual entries count as posted.'}</p>
    </FitCard>
  );
}

function BalanceSheetView({ fmt, ctx }: { fmt: (v: string) => string; ctx: LedgerCtx }) {
  const [asOf, setAsOf] = useState<string | undefined>(undefined);
  const [cash, setCash] = useState(false);
  const expand = useExpand();
  const unfolded = useExpand(); // the sections opened with their chevron; all start closed, showing their totals
  const fold = (key: string) => ({ closed: !unfolded.has(key), toggle: () => unfolded.toggle(key) });
  const { data, error, refresh } = useReport<BalanceSheet>('/api/reports/balance-sheet' + qs({ asOf, basis: cash ? 'cash' : undefined }));
  const ledger: Ledger | undefined = data ? { ctx, expand, what: cash ? 'cash-basis balance sheet' : 'balance sheet', query: (row) => ({ accountId: row.accountId, to: data.asOf, basis: cash ? 'cash' : undefined, kind: 'balance', expected: row.amount }) } : undefined;
  return (
    <FitCard>
      <div className="row">
        <b>Balance sheet</b>
        <div className="tabs" role="tablist" aria-label="Basis">
          <button type="button" role="tab" aria-selected={!cash} className={!cash ? 'on' : ''} onClick={() => setCash(false)}>Accrual</button>
          <button type="button" role="tab" aria-selected={cash} className={cash ? 'on' : ''} onClick={() => setCash(true)}>Cash basis</button>
        </div>
        {cash && <span className="chip draft" title="Cash basis is a management view. It is not generally accepted accounting principles (GAAP).">Not GAAP</span>}
        <span className="spacer" />
        <label className="muted">As of <DateInput value={asOf ?? data?.asOf ?? ''} onChange={(e) => setAsOf(e.target.value)} /></label>
        <button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={refresh}>Refresh</button>
      </div>
      <Err msg={error} />
      {data && <div className="scrolltable"><SortTable><thead><tr><th style={{ width: 70 }}>Code</th><th>Account</th><th className="num">Amount</th></tr></thead><tbody>
        {section({ title: 'Assets', ledger, rows: data.assets, total: data.totalAssets, totalLabel: 'Total assets', fmt, fold: fold('assets') })}
        {section({ title: 'Liabilities', ledger, rows: data.liabilities, total: data.totalLiabilities, totalLabel: 'Total liabilities', fmt, fold: fold('liabilities') })}
        {section({ title: 'Equity', ledger, rows: [...data.equity, { accountId: 'unclosed', code: '', name: 'Current earnings (not yet closed to equity)', amount: data.unclosedEarnings }, ...(cash && data.timingDifference && data.timingDifference !== '0' ? [{ accountId: 'timing', code: '', name: 'Timing difference to cash basis', amount: data.timingDifference }] : [])], total: data.totalEquity, totalLabel: 'Total equity', fmt, fold: fold('equity') })}
      </tbody>
      {/* not part of the body, so sorting leaves these where they are */}
      <tfoot>
        <tr><td colSpan={3}><hr style={{ border: 0, borderTop: '1px solid var(--line)' }} /></td></tr>
        <tr><td /><td><b>Total liabilities and equity</b></td><td className="num"><b>{fmt(data.totalLiabilitiesAndEquity)}</b></td></tr>
        <tr><td /><td /><td className="num">{data.balanced ? <span className="chip posted">balanced</span> : <span className="chip rev">out of balance by {fmt(data.difference)}</span>}</td></tr>
      </tfoot></SortTable></div>}
    </FitCard>
  );
}

function TrialBalanceView({ fmt, ctx }: { fmt: (v: string) => string; ctx: LedgerCtx }) {
  const [asOf, setAsOf] = useState<string | undefined>(undefined);
  const [pre, setPre] = useState(false);
  const expand = useExpand();
  const { data, error, refresh } = useReport<TrialBalance>('/api/reports/trial-balance' + qs({ asOf, preClosing: pre ? '1' : undefined }));
  return (
    <FitCard>
      <div className="row">
        <b>Trial balance</b><AccrualOnly why="It lists the ledger as posted." /><span className="spacer" />
        <label className="muted"><input type="checkbox" checked={pre} onChange={(e) => setPre(e.target.checked)} /> Before year-end closing</label>
        <label className="muted">As of <DateInput value={asOf ?? ''} onChange={(e) => setAsOf(e.target.value || undefined)} /></label>
        <button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={refresh}>Refresh</button>
      </div>
      <Err msg={error} />
      {data && <div className="scrolltable"><SortTable>
        <thead><tr><th>Code</th><th>Account</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
        <tbody>
          {data.accounts.map((a) => { const open = expand.has(a.accountId); return (
            <Fragment key={a.accountId}>
              <tr><td>{a.code}</td><td><RowToggle open={open} onClick={() => expand.toggle(a.accountId)}>{a.name}</RowToggle></td><td className="num">{fmt(a.debit)}</td><td className="num">{fmt(a.credit)}</td><td className="num">{fmt(a.balance)}</td></tr>
              {open && <tr><td /><td colSpan={4} className="inline-ledger"><InlineLedger ledger={{ ctx, expand, what: 'trial balance', query: () => ({ accountId: a.accountId, to: asOf, preClosing: pre, kind: 'balance', expected: a.balance }) }} q={{ accountId: a.accountId, to: asOf, preClosing: pre, kind: 'balance', expected: a.balance }} fmt={fmt} /></td></tr>}
            </Fragment>); })}
          <tr><td /><td><b>Total</b></td><td className="num"><b>{fmt(data.totalDebit)}</b></td><td className="num"><b>{fmt(data.totalCredit)}</b></td>
            <td className="num">{data.balanced ? <span className="chip posted">balanced</span> : <span className="chip rev">out of balance</span>}</td></tr>
        </tbody></SortTable></div>}
    </FitCard>
  );
}

function GeneralLedgerView({ fmt, accounts }: { fmt: (v: string) => string; accounts: Account[] }) {
  const [accountId, setAccountId] = useState<string>(accounts.find((a) => a.hasHistory)?.id ?? accounts[0]?.id ?? '');
  const [r, setR] = useState<{ from?: string; to?: string }>({});
  const { data, error, refresh } = useReport<GeneralLedger>(accountId ? '/api/reports/general-ledger' + qs({ accountId, ...r }) : null);
  const acc = data?.accounts[0];
  return (
    <FitCard>
      <div className="row">
        <b>General ledger</b><AccrualOnly why="The ledger is kept on the accrual basis. On the income statement and balance sheet, the Cash basis tab shows the entries behind each cash-basis figure." /><span className="spacer" />
        <Combobox value={accountId} ariaLabel="Account" onChange={(v) => setAccountId(v)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}{a.archived ? ' (archived)' : ''}</option>)}</Combobox>
        <label className="muted">From <DateInput value={r.from ?? data?.from ?? ''} onChange={(e) => setR({ ...r, from: e.target.value })} /></label>
        <label className="muted">To <DateInput value={r.to ?? data?.to ?? ''} onChange={(e) => setR({ ...r, to: e.target.value })} /></label>
        <button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={refresh}>Refresh</button>
      </div>
      <Err msg={error} />
      {acc && <div className="scrolltable"><SortTable>
        <thead><tr><th>Date</th><th>No.</th><th>Memo</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
        <tbody>
          <tr className="pintop"><td colSpan={5} className="muted">Opening balance</td><td className="num">{fmt(acc.openingBalance)}</td></tr>
          {acc.lines.map((l, i) => (
            <tr key={i}><td>{fd(l.date)}</td><td>{l.entryNumber}</td>
              <td>{l.lineMemo || l.memo}{l.source === 'year_end_close' && <> <span className="chip draft">year-end close</span></>}</td>
              <td className="num">{l.debit === '0' ? '' : fmt(l.debit)}</td><td className="num">{l.credit === '0' ? '' : fmt(l.credit)}</td><td className="num">{fmt(l.balance)}</td></tr>
          ))}
          <tr className="pinbottom"><td colSpan={3}><b>Totals and closing balance</b></td><td className="num"><b>{fmt(acc.totalDebit)}</b></td><td className="num"><b>{fmt(acc.totalCredit)}</b></td><td className="num"><b>{fmt(acc.closingBalance)}</b></td></tr>
        </tbody></SortTable></div>}
    </FitCard>
  );
}

// ---------------------------------------------------------------- Admin overview

/** The landing page of the Administration group: every admin page this person may open, each with a line about what it is for. */
function AdminHome({ mailboxes, go, healthBad, spoke, devOpen, onToggleDev }: { mailboxes: boolean; go: (t: string, p?: unknown) => void; healthBad: boolean; spoke: boolean; devOpen: boolean; onToggleDev: () => void }) {
  const can = useCan();
  const pages: [Tab, string, string, boolean][] = [
    ['health', 'Health', 'Runs “Check my books”: proof that the books agree with themselves, and what to do about any problem.', true],
    ['audit', 'Audit trail', 'Every change made to these books, newest first: who did it, when, and what it was. It cannot be edited.', true],
    ['data', 'Import & export', 'Take your books out in open formats, or bring customers, vendors and balances in from a spreadsheet.', true],
    ['mailboxes', 'Mailboxes', 'Connect a Microsoft mailbox, approve it, sign in again, and choose what it may do. Invoices, receipts and statements are captured from approved mailboxes.', mailboxes],
    ['users', 'Users', 'Who can sign in, what each person may do, passwords, names and pictures.', can('users.manage')],
    ['computers', 'Connected computers', 'Let other computers on your network work in these books: turn the server on, make a code for a new computer, and remove one.', can('users.manage') && !spoke],
    ['company', 'Company', 'The company file these books live in: back it up, or open or start another company.', can('files.manage')],
    ['settings', 'Settings', 'Company name, currency, fiscal year, number formats, document numbering and the special accounts.', true],
  ];
  // fill the window down to the page's bottom margin, so the developer-panel link can sit at the bottom right
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const fit = () => {
      const el = frame.current; if (!el) return;
      const bottom = parseFloat(getComputedStyle(el.closest('main') ?? document.body).paddingBottom) || 0;
      el.style.minHeight = `${Math.max(240, window.innerHeight - el.getBoundingClientRect().top - bottom)}px`;
    };
    fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
  return (
    <div ref={frame} style={{ display: 'flex', flexDirection: 'column' }}>
      <h1 className="sronly">Administration</h1>
      <p className="sub">Looking after the books themselves: their health, history, people and preferences.</p>
      <div className="reportcards">
        {pages.filter(([, , , show]) => show).map(([t, title, text]) => (
          <button key={t} className="reportcard" onClick={() => go(t)}>
            <b>{title}{t === 'health' && healthBad ? ' ⚠' : ''}</b><span className="muted">{text}</span>
          </button>
        ))}
      </div>
      {SHOW_DEV_PANEL && <p style={{ marginTop: 'auto', paddingTop: 18, textAlign: 'right' }}><button className="linkbtn" onClick={onToggleDev}>{devOpen ? 'Hide' : 'Show'} developer panel</button></p>}
    </div>
  );
}

// ---------------------------------------------------------------- Settings

/** One setting: the name above its description on the left, the control for the value on the right. */
function SettingRow({ id, title, description, error, children }: { id: string; title: string; description: React.ReactNode; error?: string; children: React.ReactNode }) {
  return (
    <div className="setrow">
      <div className="settext">
        <label className="settitle" htmlFor={id}>{title}</label>
        <div className="setdesc" id={`${id}-d`}>{description}</div>
      </div>
      <div className="setinput">{isValidElement(children) ? <Field bare error={error}>{children as React.ReactElement<{ className?: string }>}</Field> : children}</div>
    </div>
  );
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DECIMALS = [0, 1, 2, 3, 4, 5, 6];

const SETTINGS_TABS = [['company', 'Company'], ['numbers', 'Numbers and dates'], ['accounts', 'Special accounts'], ['documents', 'Documents'], ['tax', 'Tax rates'], ['ai', 'AI']] as const;
type SettingsTab = typeof SETTINGS_TABS[number][0];

function SettingsScreen({ settings, accounts, onSaved }: { settings: Settings; accounts: Account[]; onSaved: (s: Settings) => void }) {
  const canEdit = useCan()('settings.manage');
  const [section, setSection] = useState<SettingsTab>('company');
  const launch = useLaunchAtLogin(canEdit);
  const [fyLocked, setFyLocked] = useState(false);
  useEffect(() => { api<YearClose[]>('GET', '/api/fiscal-years').then((y) => setFyLocked(y.some((x) => x.closed))).catch(() => {}); }, []);
  const [saved, setSaved] = useState<Settings>(settings); // what the engine holds
  const [form, setForm] = useState<Settings>(settings);   // what is on the screen
  const [terms, setTerms] = useState(String(settings.defaultTermsDays));
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [failed, setFailed] = useState<Issue[]>([]); // the complaints of the latest failed save, for its message
  // The revision of the settings this screen last read or saved. A change saved by someone else in the meantime makes the next save here refuse,
  // instead of sending back the old values of every other setting and undoing their work.
  const rev = useRef(settings.rev ?? 0);
  const [conflict, setConflict] = useState<string | null>(null);
  const loadTheirs = async () => {
    try {
      const f = await api<Settings>('GET', '/api/settings');
      rev.current = f.rev ?? 0; setSaved(f); setForm(f); setTerms(String(f.defaultTermsDays)); setConflict(null); onSaved(f);
    } catch { /* the next save reports it */ }
  };
  // The lock flags change whenever a document is posted, so read them fresh instead of trusting what loaded at start-up.
  useEffect(() => {
    api<Settings>('GET', '/api/settings').then((f) => {
      setSaved((cur) => ({ ...cur, salesAccountsLocked: f.salesAccountsLocked, payablesAccountsLocked: f.payablesAccountsLocked }));
      setForm((cur) => ({ ...cur, salesAccountsLocked: f.salesAccountsLocked, payablesAccountsLocked: f.payablesAccountsLocked }));
    }).catch(() => {});
  }, []);
  const iss = (k: string) => issues.find((i) => i.path === k)?.message;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => { setForm((cur) => ({ ...cur, [k]: v })); setIssues((cur) => cur.filter((i) => i.path !== k)); };
  /** Sends one changed setting to the engine, which checks it against all the others and answers with the settings it now holds. */
  const commit = async <K extends keyof Settings>(key: K, title: string, value: Settings[K] = form[key]) => {
    if (!canEdit || JSON.stringify(value) === JSON.stringify(saved[key])) return;
    setError(null); setFailed([]); setIssues((cur) => cur.filter((i) => i.path !== key)); // another field's complaint stays until that field is edited
    try {
      const r = await api<{ settings: Settings; warnings: string[]; rev: number }>('PUT', '/api/settings', { ...saved, [key]: value, baseRev: rev.current }); rev.current = r.rev; setConflict(null);
      onSaved(r.settings); setSaved(r.settings);
      setForm((cur) => ({ ...cur, [key]: r.settings[key], salesAccountsLocked: r.settings.salesAccountsLocked, payablesAccountsLocked: r.settings.payablesAccountsLocked }));
      if (key === 'defaultTermsDays') setTerms(String(r.settings.defaultTermsDays));
      for (const w of r.warnings) toast(w, 'warn');
      toast(`${title} saved.`);
    } catch (e) {
      if (isConflict(e)) { setConflict(e.message); setForm(saved); return; }
      if (e instanceof ApiFailure) { setError(`${title} was not saved. ${e.message}`); setFailed(e.issues); setIssues((cur) => [...cur.filter((i) => !e.issues.some((n) => n.path === i.path)), ...e.issues]); }
      else setError(`${title} was not saved. ${e instanceof Error ? e.message : 'Unexpected error'}`);
    }
  };
  /** Reads the AI choices again from the engine: some things change them from outside the form (a disconnect or a switched-off service puts the company back to plain rules). */
  const refreshAi = async () => {
    try {
      const f = await api<Settings>('GET', '/api/settings');
      const ai = { appleIntelligence: f.appleIntelligence, aiRemote: f.aiRemote, aiModel: f.aiModel, aiMaxLines: f.aiMaxLines };
      rev.current = f.rev ?? rev.current; // what was read now is what this screen holds (each setting saves as soon as it is left)
      setSaved((cur) => ({ ...cur, ...ai })); setForm((cur) => ({ ...cur, ...ai })); onSaved(f);
    } catch { /* the next save reports it */ }
  };
  /** Sends several changed settings together (an AI service and its model only make sense as a pair). */
  const commitMany = async (changes: Partial<Settings>, title: string): Promise<boolean> => {
    if (!canEdit) return false;
    setError(null); setFailed([]);
    try {
      const r = await api<{ settings: Settings; warnings: string[]; rev: number }>('PUT', '/api/settings', { ...saved, ...changes, baseRev: rev.current }); rev.current = r.rev; setConflict(null);
      onSaved(r.settings); setSaved(r.settings);
      setForm((cur) => ({ ...cur, ...Object.fromEntries(Object.keys(changes).map((k) => [k, r.settings[k as keyof Settings]])), salesAccountsLocked: r.settings.salesAccountsLocked, payablesAccountsLocked: r.settings.payablesAccountsLocked }));
      for (const w of r.warnings) toast(w, 'warn');
      toast(`${title} saved.`);
      return true;
    } catch (e) {
      if (isConflict(e)) { setConflict(e.message); setForm(saved); return false; }
      if (e instanceof ApiFailure) { setError(`${title} was not saved. ${e.message}`); setFailed(e.issues); }
      else setError(`${title} was not saved. ${e instanceof Error ? e.message : 'Unexpected error'}`);
      return false;
    }
  };
  const enterSaves = (e: React.KeyboardEvent<HTMLElement>) => { if (e.key === 'Enter') (e.currentTarget as HTMLElement).blur(); };
  const props = (k: keyof Settings) => ({ id: `set-${k}`, 'aria-describedby': `set-${k}-d`, disabled: !canEdit, className: iss(k) ? 'bad' : '' });

  const text = (key: 'name' | 'productName' | 'invoicePrefix' | 'paymentPrefix' | 'creditMemoPrefix' | 'refundPrefix' | 'writeoffPrefix' | 'billPrefix' | 'billPaymentPrefix' | 'vendorCreditPrefix' | 'vendorRefundPrefix', title: string, description: React.ReactNode, maxLength?: number) => (
    <SettingRow id={`set-${key}`} title={title} description={description} error={iss(key)}>
      <input placeholder={title} {...props(key)} value={form[key]} maxLength={maxLength} onChange={(e) => set(key, e.target.value)} onBlur={() => commit(key, title)} onKeyDown={enterSaves} />
    </SettingRow>
  );
  const decimals = (key: 'amountDecimals' | 'unitDecimals', title: string, description: React.ReactNode) => (
    <SettingRow id={`set-${key}`} title={title} description={description} error={iss(key)}>
      <Combobox {...props(key)} value={form[key]} onChange={(v) => { const n = Number(v); set(key, n); void commit(key, title, n); }}>{DECIMALS.map((n) => <option key={n}>{n}</option>)}</Combobox>
    </SettingRow>
  );
  const account = (key: 'retainedEarningsAccountId' | 'receivablesAccountId' | 'depositsAccountId' | 'payablesAccountId' | 'prepaymentsAccountId' | 'badDebtAccountId', title: string, type: string, description: React.ReactNode, locked?: boolean, lockedBy?: string) => (
    <SettingRow id={`set-${key}`} title={title} description={<>{description}{locked ? <> <b>Locked now: {lockedBy}</b></> : null}</>} error={iss(key)}>
      <Combobox {...props(key)} disabled={!canEdit || !!locked} value={form[key]} onChange={(v) => { set(key, v); void commit(key, title, v); }}>
        {accounts.filter((a) => a.type === type && (!a.archived || a.id === form[key])).map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
      </Combobox>
    </SettingRow>
  );
  const preview = (() => { try { return formatAmount('1234567.891234', form.amountDecimals, form.numberFormat); } catch { return '—'; } })();

  return (
    <>
      <h1 className="sronly">Settings</h1>
      <p className="sub">{canEdit ? 'Each setting saves by itself when you leave it. The engine checks every change against the others.' : 'Only an owner can change settings.'}</p>
      <Notify kind="err" message={error} issues={failed} />
      {conflict && <ConflictNotice message={conflict} onLoad={() => { void loadTheirs(); }} />}

      <div className="tabs" role="tablist" aria-label="Settings" style={{ marginBottom: 12 }}>
        {SETTINGS_TABS.map(([id, label]) => (
          <button key={id} role="tab" id={`settab-${id}`} aria-selected={section === id} aria-controls="settings-panel" className={section === id ? 'on' : ''} onClick={() => setSection(id)}>{label}</button>
        ))}
      </div>
      <FillPane id="settings-panel" role="tabpanel" aria-labelledby={`settab-${section}`}>

      {section === 'company' && <div className="card setlist">
        {text('name', 'Company name', 'Printed on every document you send and shown in the menu.')}
        <SettingRow id="set-currency" title="Currency" description="The currency every amount in these books is kept in: three capital letters, such as USD or EUR. It also decides the symbol shown on the dashboard." error={iss('currency')}>
          <input placeholder="USD" {...props('currency')} value={form.currency} maxLength={3} onChange={(e) => set('currency', e.target.value.toUpperCase())} onBlur={() => commit('currency', 'Currency')} onKeyDown={enterSaves} />
        </SettingRow>
        <SettingRow id="set-fiscalYearStartMonth" title="Fiscal year starts in" description={<>The month your fiscal year begins. It decides what “this year” means on the dashboard and in the reports. {fyLocked ? <b>Locked now: a fiscal year has been closed.</b> : 'It cannot be changed once a fiscal year has been closed.'}</>} error={iss('fiscalYearStartMonth')}>
          <Combobox {...props('fiscalYearStartMonth')} disabled={!canEdit || fyLocked} value={form.fiscalYearStartMonth} onChange={(v) => { const n = Number(v); set('fiscalYearStartMonth', n); void commit('fiscalYearStartMonth', 'Fiscal year start', n); }}>
            {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </Combobox>
        </SettingRow>
        <SettingRow id="set-logo" title="Logo" description="Shown at the top of invoices and report PDFs, and in the top bar. PNG or JPEG, up to 1 MB.">
          <LogoSetting version={form.logoVersion} canEdit={canEdit} onChanged={(v) => { setForm((f) => ({ ...f, logoVersion: v })); setSaved((f) => ({ ...f, logoVersion: v })); onSaved({ ...saved, logoVersion: v }); }} />
        </SettingRow>
        {launch.state && <SettingRow id="set-launchAtLogin" title="Launch at login" description="Start this program when you sign in to this computer. It is a setting of this computer, not of the company, and it is off until you turn it on. You still sign in to the program as usual.">
          <LaunchAtLoginSwitch {...launch} />
        </SettingRow>}
        {text('productName', 'Product name', 'The name of this program, shown as the title of the browser tab.')}
        <SettingRow id="set-accentColor" title="Accent color" description="The highlight color for links, buttons and the page selected in the menu." error={iss('accentColor') ?? (isHex6(form.accentColor) ? accentProblem(form.accentColor) ?? undefined : undefined)}>
          <div className="row" style={{ gap: 8 }}>
            <input type="color" aria-label="Pick the accent color" disabled={!canEdit} value={/^#[0-9a-f]{6}$/i.test(form.accentColor) ? form.accentColor : '#2563eb'} onChange={(e) => set('accentColor', e.target.value)} onBlur={() => { if (!(isHex6(form.accentColor) && accentProblem(form.accentColor))) void commit('accentColor', 'Accent color'); }} />
            <input placeholder="#2563eb" {...props('accentColor')} className={iss('accentColor') || (isHex6(form.accentColor) && accentProblem(form.accentColor)) ? 'bad' : ''} style={{ flex: 1, minWidth: 0 }} value={form.accentColor} onChange={(e) => set('accentColor', e.target.value)} onBlur={() => { if (!(isHex6(form.accentColor) && accentProblem(form.accentColor))) void commit('accentColor', 'Accent color'); }} onKeyDown={(e) => { if (e.key === 'Enter' && isHex6(form.accentColor) && accentProblem(form.accentColor)) { e.preventDefault(); return; } enterSaves(e); }} />
          </div>
        </SettingRow>
      </div>}

      {section === 'numbers' && <div className="card setlist">
        <SettingRow id="set-taxRounding" title="Tax rounding" description="Whether tax is rounded on every line of a document or once on the document's total. Documents already posted keep the tax they were posted with." error={iss('taxRounding')}>
          <Combobox {...props('taxRounding')} value={form.taxRounding} onChange={(raw) => { const v = raw as Settings['taxRounding']; set('taxRounding', v); void commit('taxRounding', 'Tax rounding', v); }}>
            <option value="line">Round on each line</option><option value="document">Round once per document</option></Combobox>
        </SettingRow>
        {decimals('amountDecimals', 'Decimal places for amounts', 'How many decimals money amounts are rounded to and shown with, from 0 to 6. Use 2 for dollars and cents.')}
        {decimals('unitDecimals', 'Decimal places for prices and quantities', 'How many decimals a unit price or a quantity on a document line can have, from 0 to 6.')}
        <SettingRow id="set-numberFormat" title="Number format" description="How numbers are written: with commas and a decimal point, the European way, or with no grouping at all." error={iss('numberFormat')}>
          <Combobox {...props('numberFormat')} value={form.numberFormat} onChange={(raw) => { const v = raw as Settings['numberFormat']; set('numberFormat', v); void commit('numberFormat', 'Number format', v); }}>
            <option value="us">1,234.56</option><option value="eu">1.234,56</option><option value="plain">1234.56</option></Combobox>
        </SettingRow>
        <SettingRow id="set-dateFormat" title="Date format" description="How dates are shown on screen. Dates are stored the same way whichever you choose." error={iss('dateFormat')}>
          <Combobox {...props('dateFormat')} value={form.dateFormat} onChange={(v) => { set('dateFormat', v); void commit('dateFormat', 'Date format', v); }}><option>YYYY-MM-DD</option><option>MM/DD/YYYY</option><option>DD/MM/YYYY</option></Combobox>
        </SettingRow>
        <div className="setrow"><div className="settext"><div className="settitle">Preview</div><div className="setdesc">How 1234567.891234 looks with the settings above.</div></div><div className="setinput"><b>{preview}</b></div></div>
      </div>}

      {section === 'accounts' && <>
      <p className="muted setintro">The engine posts to these automatically. All six must be different accounts.</p>
      <div className="card setlist">
        {account('retainedEarningsAccountId', 'Retained earnings account', 'equity', 'Where each closed year’s profit or loss is carried into equity. An active equity account.')}
        {account('receivablesAccountId', 'Accounts receivable account', 'asset', 'Holds what customers owe you. An active asset account. It locks once sales documents exist.', !!form.salesAccountsLocked, 'sales documents exist.')}
        {account('depositsAccountId', 'Customer deposits account', 'liability', 'Holds customer payments you have not yet applied to an invoice. An active liability account. It locks once sales documents exist.', !!form.salesAccountsLocked, 'sales documents exist.')}
        {account('payablesAccountId', 'Accounts payable account', 'liability', 'Holds what you owe vendors. An active liability account. It locks once purchase documents exist.', !!form.payablesAccountsLocked, 'purchase documents exist.')}
        {account('prepaymentsAccountId', 'Vendor prepayments account', 'asset', 'Holds money you paid a vendor before their bill arrived. An active asset account. It locks once purchase documents exist.', !!form.payablesAccountsLocked, 'purchase documents exist.')}
        {account('badDebtAccountId', 'Bad debt expense account', 'expense', 'Where invoices you write off are recorded as an expense. An active expense account.')}
        <AllowanceSetting canEdit={canEdit} />
        <BillWriteOffSetting canEdit={canEdit} />
      </div>
      </>}

      {section === 'documents' && <div className="card setlist">
        <SettingRow id="set-defaultTermsDays" title="Default payment terms" description="Days allowed to pay. A new customer or vendor starts with this; you can change it on each one." error={iss('defaultTermsDays')}>
          <input placeholder="30" {...props('defaultTermsDays')} inputMode="numeric" value={terms} onChange={(e) => { const d = e.target.value.replace(/\D/g, '').slice(0, 3); setTerms(d); set('defaultTermsDays', Number(d) || 0); }}
            onBlur={() => commit('defaultTermsDays', 'Default payment terms', Number(terms) || 0)} onKeyDown={enterSaves} />
        </SettingRow>
        {text('invoicePrefix', 'Invoice number prefix', 'Printed in front of every invoice number, as in INV-0042. Up to 10 characters.', 10)}
        {text('paymentPrefix', 'Payment number prefix', 'In front of every customer payment number. Up to 10 characters.', 10)}
        {text('creditMemoPrefix', 'Credit memo number prefix', 'In front of every credit memo number. Up to 10 characters.', 10)}
        {text('refundPrefix', 'Refund number prefix', 'In front of every refund to a customer. Up to 10 characters.', 10)}
        {text('writeoffPrefix', 'Write-off number prefix', 'In front of every write-off of an unpaid invoice. Up to 10 characters.', 10)}
        {text('billPrefix', 'Bill number prefix', 'In front of every vendor bill number. Up to 10 characters.', 10)}
        {text('billPaymentPrefix', 'Bill payment number prefix', 'In front of every payment you make to a vendor. Up to 10 characters.', 10)}
        {text('vendorCreditPrefix', 'Vendor credit number prefix', 'In front of every credit a vendor gives you. Up to 10 characters.', 10)}
        {text('vendorRefundPrefix', 'Vendor refund number prefix', 'In front of every refund a vendor pays you. Up to 10 characters.', 10)}
      </div>}

      {section === 'tax' && <TaxRates accounts={accounts} />}

      {section === 'ai' && <AiSettings settings={form} canEdit={canEdit} onChange={commitMany} onRefresh={refreshAi} />}
      </FillPane>
    </>
  );
}

// ---------------------------------------------------------------- Developer panel

function DevPanel() {
  const [log, setLog] = useState<DevLog[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  pausedRef.current = paused;
  useEffect(() => {
    const tick = () => { if (!pausedRef.current) api<DevLog[]>('GET', '/api/dev/log').then(setLog).catch(() => {}); };
    tick();
    const t = setInterval(tick, 1200);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="dev">
      <header><b>Developer panel</b><span>live engine API log</span><span className="spacer" style={{ flex: 1 }} />
        <button onClick={() => setPaused(!paused)}>{paused ? 'Resume' : 'Pause'}</button></header>
      <div className="body">
        {log.length === 0 && <div className="req">No calls yet.</div>}
        {log.map((l) => (
          <div className="req" key={l.id} role="button" tabIndex={0} aria-expanded={open === l.id} onClick={() => setOpen(open === l.id ? null : l.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(open === l.id ? null : l.id); } }}>
            <span className={'s' + String(l.status)[0]}>{l.status}</span> {l.method} {l.path} <span style={{ opacity: .5 }}>{l.ms}ms · {l.at.slice(11, 19)}</span>
            {open === l.id && <>
              {l.request !== undefined && <pre>request: {JSON.stringify(l.request, null, 2)}</pre>}
              <pre>response: {JSON.stringify(l.response, null, 2)}</pre></>}
          </div>
        ))}
      </div>
    </div>
  );
}


function EntryHistory({ id }: { id: string }) {
  const [rows, setRows] = useState<AuditRow[]>([]);
  useEffect(() => { api<AuditRow[]>('GET', `/api/audit?recordId=${encodeURIComponent(id)}`).then(setRows).catch(() => {}); }, [id]);
  if (rows.length === 0) return <span className="muted">No history yet.</span>;
  return (
    <DataList inline rowKey={(r) => String(r.id)} rows={rows}
      columns={[
        { key: 'c0', cell: (r) => <>{fdText(r.at.slice(0, 19).replace('T', ' '))}</> },
        { key: 'c1', cell: (r) => <>{r.user}</> },
        { key: 'c2', cell: (r) => <>{r.action.replace(/_/g, ' ')}</> },
      ]} />
  );
}

/** A journal entry in a slideout: Details (the entry itself, with its actions), Files and History. */
function EntrySlideout({ title, tone, children, onClose }: { title: string; tone?: 'draft' | 'posted' | 'reversal'; onClose: () => void; children: (tab: string) => React.ReactNode }) {
  const [tab, setTab] = useState('details');
  return (
    <Slideout tone={tone} title={title} onClose={onClose} tabs={[{ id: 'details', label: 'Details' }, { id: 'files', label: 'Files' }, { id: 'history', label: 'History' }]} tab={tab} onTab={setTab}>
      {children(tab)}
    </Slideout>
  );
}

// ---------------------------------------------------------------- Periods

function Periods({ fmt }: { fmt: (v: string) => string }) {
  const m = useCan()('periods.manage');
  const [data, setData] = useState<PeriodsResult | null>(null);
  const [fy, setFy] = useState<number | undefined>(undefined);
  const [reopening, setReopening] = useState<string | null>(null);
  const [currentFy, setCurrentFy] = useState<number | undefined>(undefined); // the fiscal year that today falls in, as the engine says when no year is asked for
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (year?: number) => {
    try { const r = await api<PeriodsResult>('GET', '/api/periods' + (year ? `?fy=${year}` : '')); setData(r); if (!year) setCurrentFy(r.fiscalYearStart); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : 'Failed'); }
  }, []);
  useEffect(() => { void load(fy); }, [load, fy]);
  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(fy); } catch (e) { setError(e instanceof Error ? e.message : 'Failed'); }
  };
  if (!data) return <>{error ? <div className="banner err">{error}</div> : <span className="muted">Loading…</span>}</>;
  const year = fy ?? data.fiscalYearStart;
  return (
    <>
      <div className="row"><h1 className="sronly">Periods</h1>
        <button className="btn" data-icon="prev" title="Previous fiscal year" aria-label="Previous fiscal year" onClick={() => setFy(year - 1)}>←</button><b style={{ display: 'inline-block', minWidth: '24ch', textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>Fiscal year {data.label}</b><button className="btn" data-icon="next" title="Next fiscal year" aria-label="Next fiscal year" onClick={() => setFy(year + 1)}>→</button>
        <button className="btn" disabled={currentFy === undefined || year === currentFy} title={year === currentFy ? 'This is the current fiscal year' : 'Go to the fiscal year that today falls in'} onClick={() => setFy(undefined)}>Current</button></div>
      <p className="sub">Closing a month locks it: nothing can be posted into it. Reopening needs a reason, which is written to the audit trail.</p>
      <Notify kind="err" message={error} />
      <FiscalYears fmt={fmt} onChanged={() => load(fy)} />
      <FitCard>
        <DataList rowKey={(p) => p.key} rows={data.periods}
        columns={[
          { key: 'c0', header: 'Period', cell: (p) => <>{p.key}</> },
          { key: 'c1', header: 'Dates', className: 'muted', cell: (p) => <>{fd(p.start)} to {fd(p.end)}</> },
          { key: 'c2', header: 'Status', cell: (p) => <><span className={'chip ' + (p.status === 'closed' ? 'rev' : 'posted')}>{p.status}</span>{p.reopenReason && p.status === 'open' && <span className="muted" title={p.reopenReason}> reopened</span>}</> },
          { key: 'c3', header: 'Posted', align: 'right', cell: (p) => <>{p.posted}</> },
          { key: 'c4', header: 'Drafts', align: 'right', cell: (p) => <>{p.drafts}</> },
          { key: 'c5', align: 'right', cell: (p) => <>{p.status === 'open'
                    ? <button data-icon="lock" aria-label={`Close ${p.key}`} className="btn" disabled={!p.ended || !m || p.drafts > 0}
                      title={!m ? 'Only an owner can close periods' : !p.ended ? 'This period has not ended yet' : p.drafts > 0 ? `${p.drafts} draft ${p.drafts === 1 ? 'entry' : 'entries'} dated here must be posted or deleted first` : ''} onClick={async () => { if (await confirmWithOthers(`Closing ${p.key} stops everyone from posting into it.`, { label: 'Close period' })) void act(() => api('POST', `/api/periods/${p.key}/close`)); }}>Close</button>
                    : <button className="btn" disabled={!m || p.inClosedYear} title={p.inClosedYear ? 'This month belongs to a closed fiscal year. Reopen the fiscal year first.' : ''} onClick={async () => { if (await confirmWithOthers(`Reopening ${p.key} lets anyone post into it again.`, { label: 'Reopen' })) setReopening(p.key); }}>Reopen…</button>}</> },
        ]} />
      </FitCard>
      {reopening && <ReasonModal title={`Reopen ${reopening}`} prompt={`Why reopen ${reopening}?`} confirmLabel="Reopen" onClose={() => setReopening(null)}
        onConfirm={(reason) => { const k = reopening; setReopening(null); void act(() => api('POST', `/api/periods/${k}/reopen`, { reason })); }} />}
    </>
  );
}

function FiscalYears({ fmt, onChanged }: { fmt: (v: string) => string; onChanged: () => void }) {
  const m = useCan()('periods.manage');
  const [years, setYears] = useState<YearClose[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [reopening, setReopening] = useState<YearClose | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setYears(await api<YearClose[]>('GET', '/api/fiscal-years')); setError(null); } catch (e) { setError(e instanceof Error ? e.message : 'Failed'); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : 'Failed'); } };
  return (
    <div className="card">
      <b>Fiscal years</b>
      <p className="muted" style={{ margin: '4px 0 10px' }}>The year-end close moves the year's revenue and expenses into retained earnings with one closing entry, closes the last month, and locks the whole year.</p>
      <Notify kind="err" message={error} />
      <DataList inline rowKey={(y) => String(y.startYear)} rows={years}
        detail={(y) => open === y.startYear && !y.closed ? <>
                  {y.blockers.length > 0 && <div className="banner warn">{y.blockers.map((b) => <div key={b.code}>{b.message}</div>)}</div>}
                  <p style={{ margin: '6px 0' }}>Closing entry dated {fd(y.end)}: revenue {fmt(y.totalRevenue)}, expenses {fmt(y.totalExpenses)}, net {fmt(y.netIncome)}.</p>
                  {y.lines.length === 0 ? <p className="muted">No revenue or expense activity. The year will be locked without a closing entry.</p> : (
                    <DataList inline rowKey={(l) => l.accountId} rows={y.lines}
                    columns={[
                      { key: 'c0', header: 'Account', cell: (l) => <>{l.code} · {l.name}</> },
                      { key: 'c1', header: 'Debit', align: 'right', cell: (l) => <>{l.debit === '0' ? '' : fmt(l.debit)}</> },
                      { key: 'c2', header: 'Credit', align: 'right', cell: (l) => <>{l.credit === '0' ? '' : fmt(l.credit)}</> },
                    ]} />
                  )}
                  <div style={{ paddingTop: 10 }}><button className="btn primary" disabled={y.blockers.length > 0 || !m} onClick={async () => { if (await confirmBox(`${hereNote(await othersHere())}Close fiscal year ${y.label}? This posts the closing entry and locks the year.`, { label: 'Close year', danger: false })) void act(() => api('POST', `/api/fiscal-years/${y.startYear}/close`)); }}>Close fiscal year {y.label}</button></div>
                </> : null}
        columns={[
          { key: 'c0', header: 'Fiscal year', cell: (y) => <>{y.label}</> },
          { key: 'c1', header: 'Dates', className: 'muted', cell: (y) => <>{fd(y.start)} to {fd(y.end)}</> },
          { key: 'c2', header: 'Status', cell: (y) => <><span className={'chip ' + (y.closed ? 'rev' : 'posted')}>{y.closed ? 'closed' : 'open'}</span></> },
          { key: 'c3', header: 'Net income', align: 'right', cell: (y) => <>{fmt(y.netIncome)}</> },
          { key: 'c4', align: 'right', cell: (y) => <>{y.closed
                    ? <button className="btn" disabled={!m || years.some((o) => o.closed && o.startYear > y.startYear)} title={years.some((o) => o.closed && o.startYear > y.startYear) ? 'A later fiscal year is closed. Reopen that one first.' : ''} onClick={async () => { if (await confirmWithOthers(`Reopening fiscal year ${y.label} unlocks the year for everyone.`, { label: 'Reopen' })) setReopening(y); }}>Reopen…</button>
                    : <button className="btn" onClick={() => setOpen(open === y.startYear ? null : y.startYear)}>{open === y.startYear ? 'Hide' : 'Year-end close…'}</button>}</> },
        ]} />
      {reopening && <ReasonModal title={`Reopen fiscal year ${reopening.label}`} prompt={`Why reopen fiscal year ${reopening.label}?`} confirmLabel="Reopen" onClose={() => setReopening(null)}
        onConfirm={(reason) => { const y = reopening; setReopening(null); void act(() => api('POST', `/api/fiscal-years/${y.startYear}/reopen`, { reason })); }} />}
    </div>
  );
}

// ---------------------------------------------------------------- Audit trail

function Audit() {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [q, setQ] = useSearch();
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { api<AuditRow[]>('GET', '/api/audit?limit=200').then(setRows).catch((e) => setError(e.message)); }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <h1 className="sronly">Audit trail</h1>
      <ListBar query={q} onQuery={setQ} what="the audit trail" tip="Every change, newest first. This record is append-only: it cannot be edited or deleted."><button data-icon="refresh" title="Refresh" aria-label="Refresh" className="btn" onClick={load}>Refresh</button></ListBar>
      <Notify kind="err" message={error} />
      <FitCard>
        <DataList rowKey={(r) => String(r.id)} rows={rows.filter((r) => matches(q, r.at, r.user, r.table, r.table.replace(/_/g, ' '), r.action, r.action.replace(/_/g, ' '), r.recordId))}
          onRowClick={(_, r) => setOpen(open === r.id ? null : r.id)}
          detail={(r) => open === r.id ? <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 12 }}>{JSON.stringify(r.detail, null, 2)}</pre> : null}
          columns={[
            { key: 'c0', header: 'When', cell: (r) => <>{fdText(r.at.slice(0, 19).replace('T', ' '))}</> },
            { key: 'c1', header: 'Who', cell: (r) => <>{r.user}</> },
            { key: 'c2', header: 'What', cell: (r) => <>{r.table.replace(/_/g, ' ')} · {r.action.replace(/_/g, ' ')}</> },
            { key: 'c3', header: 'Record', className: 'muted', cell: (r) => <>{r.recordId.slice(0, 8)}</> },
          ]} />
      </FitCard>
    </>
  );
}

// ---------------------------------------------------------------- the global "+ New" menu

type NewItem = { label: string; tab: Tab; perm: string };
const NEW_GROUPS: { title: string; items: NewItem[] }[] = [
  { title: 'Purchases', items: [{ label: 'Bill', tab: 'bills', perm: 'sales.write' }, { label: 'Vendor', tab: 'vendors', perm: 'sales.write' }, { label: 'Vendor payment', tab: 'billpayments', perm: 'sales.write' }, { label: 'Vendor credit', tab: 'vendorcredits', perm: 'sales.write' }] },
  { title: 'Accounting', items: [{ label: 'Journal entry', tab: 'journal', perm: 'entries.write' }, { label: 'Account', tab: 'accounts', perm: 'accounts.write' }, { label: 'Bank statement import', tab: 'bank', perm: 'bank.write' }, { label: 'Recurring template', tab: 'recurring', perm: 'entries.write' }] },
  { title: 'Sales', items: [{ label: 'Invoice', tab: 'invoices', perm: 'sales.write' }, { label: 'Customer', tab: 'customers', perm: 'sales.write' }, { label: 'Payment received', tab: 'payments', perm: 'sales.write' }, { label: 'Credit memo', tab: 'creditmemos', perm: 'sales.write' }] },
];

/** One place, on every page, to start something new. It only opens a blank form over the page you are on; what you may do is still decided by your role there. */
function NewMenu({ can, onNew }: { can: (p: string) => boolean; onNew: (i: NewItem) => void }) {
  const [at, setAt] = useState<{ left: number; bottom: number } | null>(null); // where the pop-up sits while it is open
  const open = at !== null;
  const box = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const close = (refocus = false) => { setAt(null); if (refocus) box.current?.querySelector('button')?.focus(); };
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(true); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [open]);
  useEffect(() => { if (open) pop.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus(); }, [open]);
  const groups = NEW_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => can(i.perm)).sort((a, b) => a.label.localeCompare(b.label)) })).filter((g) => g.items.length > 0); // A to Z within each column
  if (!groups.length) return null;
  // The pop-up opens beside the menu, level with its button. It is drawn on the page itself (not inside the menu, which clips and scrolls).
  const toggle = (e: React.MouseEvent) => {
    if (open) return close();
    // Beside the mouse, so the eye does not have to travel; a keyboard "click" has no mouse, so it opens beside the button instead.
    if (e.detail > 0) { setAt({ left: e.clientX + 14, bottom: Math.max(12, window.innerHeight - e.clientY - 14) }); return; }
    const r = box.current?.getBoundingClientRect(); const nav = document.getElementById('mainmenu')?.getBoundingClientRect();
    const collapsed = !!document.querySelector('.app.menu-closed');
    setAt({ left: collapsed ? 68 : (nav?.right ?? 264) + 8, bottom: Math.max(12, window.innerHeight - (r?.bottom ?? window.innerHeight)) });
  };
  // Keep the whole card on the screen, whatever the pointer position.
  useLayoutEffect(() => {
    const el = pop.current; if (!el || !at) return;
    const r = el.getBoundingClientRect();
    const left = Math.max(12, Math.min(at.left, window.innerWidth - 12 - r.width));
    if (left !== at.left) setAt({ ...at, left });
  }, [at]);
  return (
    <div className="navnew" ref={box}>
      <button className="navtop" aria-haspopup="menu" aria-expanded={open} title="New" onClick={toggle}>
        <svg className="navicon" aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" /></svg><span>New</span>
      </button>
      {open && createPortal(<>
        <div className="newmenu-backdrop" aria-hidden="true" onMouseDown={() => close()} />
        <div className="newmenu-pop newmenu-cols" ref={pop} role="menu" aria-label="Create new" style={{ position: 'fixed', left: at.left, bottom: at.bottom, right: 'auto', zIndex: 60, gridTemplateColumns: `repeat(${groups.length}, minmax(170px, 1fr))` }}>
          <p className="newmenu-hint" role="presentation">Choose what to create. It opens on a blank form; nothing is saved until you save it.</p>
          {groups.map((g) => (
            <div key={g.title} role="group" aria-label={g.title}>
              <div className="newmenu-title">{g.title}</div>
              {g.items.map((i) => <button key={i.label} role="menuitem" className="newmenu-item" onClick={() => { close(); onNew(i); }}>{i.label}</button>)}
            </div>
          ))}
        </div>
      </>, document.body)}
    </div>
  );
}

