// How an email is shown (Phase 4). One definition for the engine and the screen, so they cannot drift: an email is shown in a frame with every permission off
// and a policy that allows no network, so nothing in it can run, load a picture (that would tell the sender it was opened) or send anything.

/** The content policy of the frame: nothing may load or run. */
export const FRAME_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

const escText = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The whole document placed in the frame. The policy comes first, before any of the email's own markup, and is always set (an empty one falls back to the full policy). */
export function frameDocument(m: { html: string | null; text: string; policy?: string }): string {
  const policy = (m.policy && m.policy.trim() ? m.policy : FRAME_POLICY).replace(/"/g, '&quot;');
  const body = m.html ?? `<pre style="white-space:pre-wrap;font:inherit;margin:0">${escText(m.text)}</pre>`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>body{font:14px/1.5 -apple-system,system-ui,sans-serif;margin:14px;color:#222;word-break:break-word}table{max-width:100%}</style>${body}`;
}
