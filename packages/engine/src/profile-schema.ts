// Migration 11: a person's profile (first name, last name, picture).
//
// The name shown for a person is "First Last" when both are filled in, and the username otherwise. `users.name` already exists and is
// read everywhere (the audit trail, sign-in, the menu), so it stays, but it is now always that shown name: the engine writes it in the
// same statement as the parts, and a trigger refuses any other value, so no screen can ever show a different name from another.
// The picture is stored inside the company file, so a backup carries it. Only PNG, JPEG and WebP are accepted (never SVG, which can
// carry scripts), small, with a fingerprint the health check re-reads. Applied migrations are frozen: never edit this one.

export const MAX_AVATAR_BYTES = 128 * 1024;
export const MAX_AVATAR_PIXELS = 1024;
/** Each part is at most 39 characters, so "First Last" always fits the existing 80 character name rule. */
export const MAX_NAME_PART = 39;

const SHOWN = (u: string) => `CASE WHEN ${u}.first_name IS NOT NULL AND ${u}.last_name IS NOT NULL THEN ${u}.first_name || ' ' || ${u}.last_name ELSE ${u}.username END`;
const PART_BAD = (c: string) =>
  `(length(trim(${c})) = 0 OR ${c} <> trim(${c}) OR length(${c}) > ${MAX_NAME_PART} OR instr(${c}, char(0)) > 0 OR ${c} GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*') OR ${c} GLOB '*  *')`;

const PROFILE_RULES = `
  SELECT RAISE(ABORT, 'first name and last name go together: fill in both or neither')
    WHERE (NEW.first_name IS NULL) <> (NEW.last_name IS NULL);
  SELECT RAISE(ABORT, 'first name must be 1 to ${MAX_NAME_PART} characters, without extra spaces or control characters')
    WHERE NEW.first_name IS NOT NULL AND ${PART_BAD('NEW.first_name')};
  SELECT RAISE(ABORT, 'last name must be 1 to ${MAX_NAME_PART} characters, without extra spaces or control characters')
    WHERE NEW.last_name IS NOT NULL AND ${PART_BAD('NEW.last_name')};
  SELECT RAISE(ABORT, 'the picture, its type and its fingerprint go together')
    WHERE (NEW.avatar IS NULL) <> (NEW.avatar_type IS NULL) OR (NEW.avatar IS NULL) <> (NEW.avatar_sha256 IS NULL);
  SELECT RAISE(ABORT, 'the picture must be a PNG, JPEG or WebP image of at most ${MAX_AVATAR_BYTES} bytes whose content matches its type')
    WHERE NEW.avatar IS NOT NULL AND NOT (
      typeof(NEW.avatar) = 'blob' AND length(NEW.avatar) BETWEEN 12 AND ${MAX_AVATAR_BYTES} AND length(NEW.avatar_sha256) = 64 AND (
        (NEW.avatar_type = 'image/png' AND hex(substr(NEW.avatar, 1, 8)) = '89504E470D0A1A0A')
        OR (NEW.avatar_type = 'image/jpeg' AND hex(substr(NEW.avatar, 1, 3)) = 'FFD8FF')
        OR (NEW.avatar_type = 'image/webp' AND hex(substr(NEW.avatar, 1, 4)) = '52494646' AND hex(substr(NEW.avatar, 9, 4)) = '57454250')));
  SELECT RAISE(ABORT, 'the shown name must be "First Last" when both are filled in, and the username otherwise')
    WHERE NEW.name IS NOT (${SHOWN('NEW')});
`;

export const PROFILE_MIGRATION = `
ALTER TABLE users ADD COLUMN first_name TEXT;
ALTER TABLE users ADD COLUMN last_name TEXT;
ALTER TABLE users ADD COLUMN avatar BLOB;
ALTER TABLE users ADD COLUMN avatar_type TEXT;
ALTER TABLE users ADD COLUMN avatar_sha256 TEXT;

-- people who existed before have no first and last name, so they are shown by username
UPDATE users SET name = username;

CREATE TRIGGER users_profile_valid_insert BEFORE INSERT ON users BEGIN ${PROFILE_RULES} END;

CREATE TRIGGER users_profile_valid_update BEFORE UPDATE OF name, username, first_name, last_name, avatar, avatar_type, avatar_sha256 ON users
BEGIN ${PROFILE_RULES} END;
`;
