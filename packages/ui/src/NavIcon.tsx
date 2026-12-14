// The icons of the side menu, shared by Books and PostMark.
const NAV_ICONS: Record<string, React.ReactNode> = {
  Dashboard: <><rect x="3" y="3" width="7" height="7" rx="0" /><rect x="14" y="3" width="7" height="7" rx="0" /><rect x="3" y="14" width="7" height="7" rx="0" /><rect x="14" y="14" width="7" height="7" rx="0" /></>,
  Sales: <><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z" /><path d="M9 8h6M9 12h6" /></>,
  Purchases: <><path d="M3 4h2.2l2.3 11h10.2l2-8H6.3" /><circle cx="9.5" cy="19.5" r="1.2" /><circle cx="16.5" cy="19.5" r="1.2" /></>,
  Accounting: <><path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z" /><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3" /><path d="M9 8h6" /></>,
  Ingestion: <><path d="M12 3v10" /><path d="M8 9.5l4 4 4-4" /><path d="M3 13.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5.5h-5.5a3.5 3.5 0 0 1-7 0z" /></>,
  Mail: <><rect x="3" y="5" width="18" height="14" rx="0" /><path d="M3.5 7l8.5 6 8.5-6" /></>,
  Reports: <><path d="M4 20V11M10 20V4M16 20v-6M22 20H2" /></>,
  'Tax return': <><path d="M6 3h9l4 4v14H6z" /><path d="M15 3v4h4" /><path d="M9 12h6M9 16h4" /></>,
  Administration: <><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></>,
};
export function NavIcon({ name }: { name: string }) {
  return <svg className="navicon" aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{NAV_ICONS[name]}</svg>;
}
