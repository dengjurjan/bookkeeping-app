// Migration 50: the recurring timer (KP-9).
//
// Recurring templates (migration 10) used to run only when a person pressed "Run what is due". An owner can now switch on a timer for a
// company file; it is OFF unless an owner switches it on, and each company file has its own switch. The timer runs the very same function as
// the button, so a template makes exactly what it says (drafts or posted) and a closed period still keeps a draft with the reason.
//
//  recurring_timer       one row (id 1): whether the timer is on, which owner switched it on, and when it last looked. The database allows it to be
//                        switched on only for an active owner; switching it off clears who and when.
//  recurring_timer_runs  what the timer did each time it created something, met a problem, or had to stop. Append only: a run is never edited
//                        or deleted, and its counts must add up.
// Applied migrations are frozen: never edit this one.

const ACTIVE_OWNER = (id: string) => `EXISTS (SELECT 1 FROM users WHERE id = ${id} AND role = 'owner' AND active = 1)`;

export const RECURRING_TIMER_MIGRATION = `
CREATE TABLE recurring_timer(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  enabled_by TEXT REFERENCES users(id),
  enabled_at TEXT,
  last_checked_at TEXT,
  updated_at TEXT NOT NULL,
  CHECK((enabled = 1 AND enabled_by IS NOT NULL AND enabled_at IS NOT NULL) OR (enabled = 0 AND enabled_by IS NULL AND enabled_at IS NULL)));

CREATE TRIGGER recurring_timer_owner_insert BEFORE INSERT ON recurring_timer
WHEN NEW.enabled = 1 AND NOT ${ACTIVE_OWNER('NEW.enabled_by')}
BEGIN SELECT RAISE(ABORT, 'the recurring timer can only be switched on by an active owner'); END;
CREATE TRIGGER recurring_timer_owner_update BEFORE UPDATE ON recurring_timer
WHEN NEW.enabled = 1 AND (OLD.enabled = 0 OR NEW.enabled_by IS NOT OLD.enabled_by) AND NOT ${ACTIVE_OWNER('NEW.enabled_by')}
BEGIN SELECT RAISE(ABORT, 'the recurring timer can only be switched on by an active owner'); END;
CREATE TRIGGER recurring_timer_no_delete BEFORE DELETE ON recurring_timer
BEGIN SELECT RAISE(ABORT, 'the recurring timer setting cannot be deleted; switch it off instead'); END;

CREATE TABLE recurring_timer_runs(
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  authorized_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK(status IN ('ok','problems','stopped')),
  created INTEGER NOT NULL CHECK(created >= 0),
  posted INTEGER NOT NULL CHECK(posted >= 0),
  drafted INTEGER NOT NULL CHECK(drafted >= 0),
  failed INTEGER NOT NULL CHECK(failed >= 0),
  message TEXT NOT NULL CHECK(length(message) <= 1000),
  detail TEXT NOT NULL CHECK(json_valid(detail)),
  CHECK(posted + drafted = created),
  CHECK(status <> 'ok' OR failed = 0),
  CHECK(status <> 'stopped' OR (created = 0 AND failed = 0 AND length(message) > 0)));
CREATE INDEX idx_recurring_timer_runs_at ON recurring_timer_runs(at);
CREATE TRIGGER recurring_timer_runs_no_update BEFORE UPDATE ON recurring_timer_runs
BEGIN SELECT RAISE(ABORT, 'a record of what the recurring timer did cannot be changed'); END;
CREATE TRIGGER recurring_timer_runs_no_delete BEFORE DELETE ON recurring_timer_runs
BEGIN SELECT RAISE(ABORT, 'a record of what the recurring timer did cannot be deleted'); END;
`;
