// The fonts for invoice and report PDFs. The PDF library's built-in fonts only know Western European text, so a name like
// "Łukasz" or "Иванов", or a euro sign, came out wrong. Liberation Sans (Latin, Greek and Cyrillic) is already part of the app
// through the PDF reader library (pdfjs-dist), so it is embedded from there; nothing extra is downloaded or shipped.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

type Registrar = { registerFont(name: string, src: Buffer): unknown };

let cache: { regular: Buffer; bold: Buffer } | null | undefined;
function load() {
  if (cache !== undefined) return cache;
  try {
    const dir = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts');
    cache = { regular: readFileSync(join(dir, 'LiberationSans-Regular.ttf')), bold: readFileSync(join(dir, 'LiberationSans-Bold.ttf')) };
  } catch { cache = null; }
  return cache;
}

/** Whether the Unicode fonts could be found (a test and the health of the PDFs depend on it). */
export const unicodeFontsAvailable = () => load() !== null;

/** Registers the body fonts on a document and returns their names; falls back to the built-in fonts only if the files are missing. */
export function useBodyFonts(doc: Registrar): { regular: string; bold: string } {
  const f = load();
  if (!f) return { regular: 'Helvetica', bold: 'Helvetica-Bold' };
  doc.registerFont('Body', f.regular);
  doc.registerFont('Body-Bold', f.bold);
  return { regular: 'Body', bold: 'Body-Bold' };
}
