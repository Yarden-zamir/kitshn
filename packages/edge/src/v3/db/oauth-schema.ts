// Not from schema.ts, which imports this file.
const sqlList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");

export const REQUEST_STATES = ["proposed", "code_issued", "completed", "denied", "expired"] as const;
export const CONNECTION_STATES = ["connected", "expired", "revoked"] as const;

// Digest columns take lowercase SHA-256 hex. The caller hashes before binding SQL parameters.
const digest = (name: string) => `TEXT CHECK (length(${name}) = 64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;

// Times are Unix milliseconds. An older kitshn that comes back makes its indexes on these tables again, so the columns
// that those name (`status`, `initiator_id`, `code_hash`, `granted_by`, `state`, `expires_at`) keep their names.
export const OAUTH_TABLES = {
  /** What a signed-in person looks at before an app gets anything. A stranger never writes here. */
  oauth_auth_requests: `CREATE TABLE IF NOT EXISTS oauth_auth_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    state_param TEXT,
    allows_refresh INTEGER NOT NULL CHECK (allows_refresh IN (0, 1)),
    code_challenge TEXT NOT NULL,
    initiator_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN (${sqlList(REQUEST_STATES)})),
    choice TEXT CHECK (choice IS NULL OR json_valid(choice)),
    proved_at INTEGER,
    opened_by TEXT CHECK (opened_by IS NULL OR json_valid(opened_by)),
    code_hash ${digest("code_hash")},
    connection_id TEXT REFERENCES oauth_connections (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    CHECK (status != 'code_issued' OR (choice IS NOT NULL AND code_hash IS NOT NULL))
  ) STRICT, WITHOUT ROWID`,

  /** The proof of one app: which Member calls, and until when. What it may do stands in its Wires. */
  oauth_connections: `CREATE TABLE IF NOT EXISTS oauth_connections (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    member_id TEXT UNIQUE REFERENCES members (id) ON DELETE SET NULL,
    granted_by TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN (${sqlList(CONNECTION_STATES)})),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    refresh_hash ${digest("refresh_hash")},
    renewed_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    last_used_at INTEGER,
    ended_at INTEGER,
    ended_reason TEXT,
    opened_by TEXT CHECK (opened_by IS NULL OR json_valid(opened_by)),
    CHECK (state = 'connected' OR refresh_hash IS NULL)
  ) STRICT, WITHOUT ROWID`,
};

/** Ends the open requests of the app to one person, for the triggers of its connection. */
export const appRequestsEnd = (row: "NEW" | "OLD") =>
  `UPDATE asks SET state = 'expired' WHERE caller = ${row}.member_id AND state = 'pending';`;

/** The same for its requests to several people, also approved ones that kitshn has not started yet. */
const SEVERAL_END = `UPDATE request_parents SET closed='stale',closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER),attempt=NULL
    WHERE closed IS NULL AND caller=`;
export const APP_REQUESTS_OF_SEVERAL = [
  `CREATE TRIGGER IF NOT EXISTS oauth_connection_ends_several AFTER UPDATE OF state ON oauth_connections
    WHEN OLD.state = 'connected' AND NEW.state != 'connected' AND NEW.ended_reason IS NOT 'signed in again'
      AND NEW.member_id IS NOT NULL
    BEGIN ${SEVERAL_END}NEW.member_id; END`,
  `CREATE TRIGGER IF NOT EXISTS oauth_connection_goes_several AFTER DELETE ON oauth_connections
    WHEN OLD.state = 'connected' AND OLD.member_id IS NOT NULL
    BEGIN ${SEVERAL_END}OLD.member_id; END`,
] as const;

/**
 * The tables of the closed code before, with other columns. They are empty in every kitshn: only `startConsent` of
 * `oauth/pending.ts` ever wrote to them (cf23cacaf), and nothing but its own test ever imported that file.
 */
export const OLD_OAUTH_TABLES = {
  when: "SELECT 1 FROM pragma_table_info('oauth_connections') WHERE name = 'card_ids'",
  run: ["oauth_tokens", "oauth_auth_requests", "oauth_connections", "oauth_clients"].map(
    (table) => `DROP TABLE IF EXISTS ${table}`,
  ),
};

export const OAUTH_ADDITIONS = [
  // An older kitshn that came back made these two again.
  "DROP TABLE IF EXISTS oauth_tokens",
  "DROP TABLE IF EXISTS oauth_clients",
  "CREATE INDEX IF NOT EXISTS oauth_auth_req_initiator ON oauth_auth_requests (initiator_id, status, expires_at)",
  "CREATE UNIQUE INDEX IF NOT EXISTS oauth_auth_req_code ON oauth_auth_requests (code_hash) WHERE code_hash IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS oauth_connections_state ON oauth_connections (state, expires_at)",
  "CREATE INDEX IF NOT EXISTS oauth_connections_grantor ON oauth_connections (granted_by, state)",
];
