// Migration 41: the company logo.
//
// One picture per company, kept inside the company file so a backup carries it. Like a person's picture it is PNG or JPEG only (never SVG,
// which can carry scripts; WebP cannot be drawn on a PDF), limited in size, and stored with a fingerprint that the health check re-reads.
// The database refuses anything else even if the engine is bypassed. Applied migrations are frozen: never edit this one.

export const MAX_LOGO_BYTES = 1024 * 1024;
export const MAX_LOGO_PIXELS = 2000;

const LOGO_RULES = `
  SELECT RAISE(ABORT, 'the logo must be a PNG or JPEG image of at most ${MAX_LOGO_BYTES} bytes whose content matches its type, with a fingerprint')
    WHERE NOT (
      typeof(NEW.image) = 'blob' AND length(NEW.image) BETWEEN 12 AND ${MAX_LOGO_BYTES} AND length(NEW.sha256) = 64 AND (
        (NEW.content_type = 'image/png' AND hex(substr(NEW.image, 1, 8)) = '89504E470D0A1A0A')
        OR (NEW.content_type = 'image/jpeg' AND hex(substr(NEW.image, 1, 3)) = 'FFD8FF')));
`;

export const LOGO_MIGRATION = `
CREATE TABLE company_logo (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  image BLOB NOT NULL,
  content_type TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TRIGGER company_logo_valid_insert BEFORE INSERT ON company_logo BEGIN ${LOGO_RULES} END;
CREATE TRIGGER company_logo_valid_update BEFORE UPDATE ON company_logo BEGIN ${LOGO_RULES} END;
`;
