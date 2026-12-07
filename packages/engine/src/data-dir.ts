// Where company files live unless a company is saved elsewhere: ~/<product>/Data in the user's home folder on every system
// (/Users/ana/Books/Data, C:\Users\ana\Books\Data, /home/ana/Books/Data). Visible to the user, not hidden in app data.
// A computer that already has company files in the earlier place (Documents/<product>) and none in the new one keeps the earlier place,
// so nothing seems to disappear after an update.
import { posix, win32 } from 'node:path';

export function defaultDataDir(o: { home: string; documents: string; product: string; hasCompanyFiles: (dir: string) => boolean; platform?: NodeJS.Platform }): string {
  const p = (o.platform ?? process.platform) === 'win32' ? win32 : posix;
  const fresh = p.join(o.home, o.product, 'Data');
  const earlier = p.join(o.documents, o.product);
  return !o.hasCompanyFiles(fresh) && o.hasCompanyFiles(earlier) ? earlier : fresh;
}
