import { rmSync } from 'node:fs';

/**
 * Removes a test's temporary folder. A test's cleanup may run before the company file it opened is closed, and Windows refuses to delete a
 * file that is still open (EPERM or EBUSY). Retrying covers the short wait for a process to let go; a folder that still cannot be removed is
 * left in the system's temp folder, which is harmless, rather than failing a test that has already passed.
 */
export function removeDir(path: string): void {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left for the system's temp cleaning */ }
}
