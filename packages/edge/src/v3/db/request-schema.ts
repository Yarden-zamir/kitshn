// Private extension of Ask. Never insert a second, independently spendable legacy approval.
// The integration migration owns activation and excludes all four tables from backup.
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
] as const;
