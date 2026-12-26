/**
 * Who may read which request in History (`requests/history-index.ts`). `request_history` has one row for each request, in
 * the order of the list, below the people it is for. `failed`: it ended without a run. The triggers keep it right
 * whatever closes or deletes a request. An older kitshn writes neither table, so each update adds what it left out, for
 * everybody (`''`): the page of each request still decides who sees it.
 */
const FAILED = "('denied','stale','expired')";
const AUDIENCE = (row: string) => `coalesce(json_extract(${row}.frozen,'$.audience'),'')`;
const REQUEST_HISTORY_ROWS = `INSERT OR IGNORE INTO request_history
  SELECT ${AUDIENCE("p")}, p.expires_at, p.id, coalesce(p.closed IN ${FAILED},0) FROM request_parents p`;
const REQUEST_HISTORY = [
  `CREATE TABLE request_audiences (
    member TEXT NOT NULL, audience TEXT NOT NULL, PRIMARY KEY (member,audience)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE request_history (
    audience TEXT NOT NULL, expires_at INTEGER NOT NULL, id TEXT NOT NULL, failed INTEGER NOT NULL,
    PRIMARY KEY (audience,expires_at,id)
  ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX request_history_failed ON request_history(audience,expires_at,id) WHERE failed=1",
  `CREATE TRIGGER request_history_close AFTER UPDATE OF closed ON request_parents
    WHEN NEW.closed IN ${FAILED} BEGIN UPDATE request_history SET failed=1
      WHERE audience=${AUDIENCE("NEW")} AND expires_at=NEW.expires_at AND id=NEW.id; END`,
  `CREATE TRIGGER request_history_delete AFTER DELETE ON request_parents BEGIN DELETE FROM request_history
      WHERE audience=${AUDIENCE("OLD")} AND expires_at=OLD.expires_at AND id=OLD.id; END`,
] as const;
/** For a kitshn that has combined approvals already. */
export const REQUEST_HISTORY_ADDITION = {
  when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_parents'
    AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_history')`,
  run: REQUEST_HISTORY,
} as const;
/**
 * A request some days after its end: only what its page and its row in History show (`requests/past.ts`). It keeps its row
 * in `request_history`, so that one does not go with `request_parents` any more.
 */
const PAST_REQUESTS = [
  `CREATE TABLE past_requests (
    id TEXT PRIMARY KEY, audience TEXT NOT NULL, expires_at INTEGER NOT NULL, closed_at INTEGER NOT NULL,
    page TEXT NOT NULL CHECK (json_valid(page))
  ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX past_request_retention ON past_requests(closed_at)",
  `CREATE TRIGGER past_request_delete AFTER DELETE ON past_requests BEGIN DELETE FROM request_history
      WHERE audience=OLD.audience AND expires_at=OLD.expires_at AND id=OLD.id; END`,
  "DROP TRIGGER request_history_delete",
  `CREATE TRIGGER request_history_delete AFTER DELETE ON request_parents
    WHEN NOT EXISTS (SELECT 1 FROM past_requests WHERE id=OLD.id) BEGIN DELETE FROM request_history
      WHERE audience=${AUDIENCE("OLD")} AND expires_at=OLD.expires_at AND id=OLD.id; END`,
] as const;
export const PAST_REQUESTS_ADDITION = {
  when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_history'
    AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='past_requests')`,
  run: PAST_REQUESTS,
} as const;
export const REQUEST_HISTORY_REPAIR = {
  when: `SELECT 1 WHERE 2=(SELECT count(*) FROM sqlite_master
    WHERE type='table' AND name IN ('request_parents','request_history'))`,
  run: [REQUEST_HISTORY_ROWS],
} as const;

// Private extension of Ask. Never insert a second, independently spendable legacy approval.
// The integration migration owns activation and excludes all of its tables from backup.
export const REQUEST_SCHEMA = [
  `CREATE TABLE request_parents (
    id TEXT PRIMARY KEY,
    caller TEXT NOT NULL,
    frozen TEXT NOT NULL CHECK (json_valid(frozen)),
    attempt TEXT CHECK (attempt IS NULL OR json_valid(attempt)),
    expires_at INTEGER NOT NULL,
    closed TEXT CHECK (closed IN ('denied','cancelled','expired','stale','consumed')),
    closed_at INTEGER,
    CHECK ((closed IS NULL) = (closed_at IS NULL)),
    CHECK (id IS json_extract(frozen,'$.id') AND caller IS json_extract(frozen,'$.origin.caller')
      AND expires_at IS json_extract(frozen,'$.expiresAt'))
  ) STRICT`,
  "CREATE INDEX request_due ON request_parents(expires_at) WHERE closed IS NULL",
  "CREATE INDEX request_caller ON request_parents(caller) WHERE closed IS NULL",
  `CREATE UNIQUE INDEX request_pending ON request_parents(caller,
    json_extract(frozen,'$.op'),json_extract(frozen,'$.origin')) WHERE closed IS NULL`,
  "CREATE INDEX request_retention ON request_parents(closed_at) WHERE closed_at IS NOT NULL",
  `CREATE TABLE request_rows (
    parent TEXT NOT NULL REFERENCES request_parents(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    requirement TEXT NOT NULL CHECK (json_valid(requirement)),
    nonce TEXT NOT NULL,
    PRIMARY KEY (parent,id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE request_answers (
    parent TEXT NOT NULL,
    row_id TEXT NOT NULL,
    principal TEXT,
    decision TEXT NOT NULL CHECK (json_valid(decision)),
    PRIMARY KEY (parent,row_id),
    FOREIGN KEY (parent,row_id) REFERENCES request_rows(parent,id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID`,
  // A denial closes the request. Only affirmative answers reserve a principal.
  `CREATE UNIQUE INDEX request_approvals ON request_answers(parent,principal)
    WHERE json_extract(decision,'$.action')='approve'`,
  `CREATE TABLE request_receipts (
    parent TEXT PRIMARY KEY REFERENCES request_parents(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK (outcome IN ('committed','confirmed'))
  ) STRICT`,
  ...REQUEST_HISTORY,
  ...PAST_REQUESTS,
] as const;
