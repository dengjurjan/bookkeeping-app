/** True when `url` is exactly on `origin`: same scheme, host and port. A prefix match is not enough: port 51740 starts with port 5174. */
export function sameOrigin(url: string, origin: string): boolean {
  try {
    const a = new URL(url);
    const b = new URL(origin);
    return a.origin !== 'null' && a.origin === b.origin;
  } catch { return false; }
}
