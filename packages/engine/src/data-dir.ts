// Where company files live unless a company is saved elsewhere: ~/<product>/Data in the user's home folder on every system
// (/Users/ana/Bookkeeping/Data, C:\Users\ana\Bookkeeping\Data, /home/ana/Bookkeeping/Data). Visible to the user, not hidden in app data.
// A computer that already has company files in an earlier place and none in the new one keeps the earlier place, so nothing seems to
// disappear after an update. The earlier places are, newest first: <home>/<an earlier product name>/Data (the program was called Books
// before it was called Bookkeeping), <documents>/<an earlier product name>, and <documents>/<product>.
import { posix, win32 } from 'node:path';

/** What the program was called before, whose folders are still looked in. */
export const EARLIER_PRODUCT_NAMES = ['Books'];

export function defaultDataDir(o: { home: string; documents: string; product: string; hasCompanyFiles: (dir: string) => boolean; platform?: NodeJS.Platform; earlierNames?: string[] }): string {
  const p = (o.platform ?? process.platform) === 'win32' ? win32 : posix;
  const fresh = p.join(o.home, o.product, 'Data');
  if (o.hasCompanyFiles(fresh)) return fresh;
  const names = (o.earlierNames ?? EARLIER_PRODUCT_NAMES).filter((n) => n !== o.product);
  const earlier = [...names.flatMap((n) => [p.join(o.home, n, 'Data'), p.join(o.documents, n)]), p.join(o.documents, o.product)];
  return earlier.find((d) => o.hasCompanyFiles(d)) ?? fresh;
}

/**
 * Where the app keeps its own settings (the list of companies, the last one open, the key store): <app data>/<product>. An install made
 * when the program was still called Books already has that folder, and keeps using it, so renaming the program loses nothing.
 */
export function userDataDir(o: { appData: string; product: string; exists: (dir: string) => boolean; platform?: NodeJS.Platform; earlierNames?: string[] }): string {
  const p = (o.platform ?? process.platform) === 'win32' ? win32 : posix;
  const current = p.join(o.appData, o.product);
  if (o.exists(current)) return current;
  const earlier = (o.earlierNames ?? EARLIER_PRODUCT_NAMES).filter((n) => n !== o.product).map((n) => p.join(o.appData, n)).find((d) => o.exists(d));
  return earlier ?? current;
}
