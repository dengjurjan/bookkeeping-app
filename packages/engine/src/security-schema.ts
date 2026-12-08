// Migration 12: a tamper-evident audit trail and sign-in sessions that can be seen and ended.
//
// Every audit row now carries a fingerprint (SHA-256) made from its own content AND the fingerprint of the row before it, so the rows
// form a chain: removing, changing or inserting a row anywhere breaks every fingerprint after it, and the health check re-reads the
// chain. The database refuses a new audit row without a 64-character fingerprint (it cannot compute one itself, so the engine does, and
// the health check proves it did). Rows written before this migration have no fingerprint; the chain starts at the first one that has.
// Sessions get a "last seen" time so an idle sign-in ends by itself. Applied migrations are frozen: never edit this one.

export const SECURITY_MIGRATION = `
ALTER TABLE change_log ADD COLUMN hash TEXT;
CREATE TRIGGER change_log_hash_required BEFORE INSERT ON change_log
WHEN NEW.hash IS NULL OR length(NEW.hash) <> 64 OR NEW.hash GLOB '*[^0-9a-f]*'
BEGIN SELECT RAISE(ABORT, 'every audit record carries the fingerprint that chains it to the one before'); END;
ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;
`;

// Sign-ins made over the network remember the computer they were made on (the id of its device). A sign-in made at the server's own window has none.
// A token is then good only where it was made: shown by the same computer that signed in, or at the server's own window for one made there.
// Sessions made before this migration have no computer and so are good at the server's own window only; people on other computers sign in again.
export const SESSION_DEVICE_MIGRATION = `
ALTER TABLE sessions ADD COLUMN device_id TEXT;
`;
