import { READ_SCOPE, readResource } from "../oauth/discovery.ts";
import { MAX_SHARED_CARDS } from "../oauth/read-policy.ts";

// Digest columns take lowercase SHA-256 hex. The caller hashes before binding SQL parameters.
const digest = (name: string) => `TEXT CHECK (length(${name}) = 64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;
const binding = `
    issuer TEXT NOT NULL CHECK (length(issuer) > 0),
    resource TEXT NOT NULL CHECK (resource = issuer || '${readResource("")}')`;
const consent = `
    ${binding},
    scope TEXT NOT NULL CHECK (scope = '${READ_SCOPE}'),
    allows_refresh INTEGER NOT NULL CHECK (allows_refresh IN (0, 1))`;
const selection = `TEXT CHECK (card_ids IS NULL OR
    (json_valid(card_ids) AND json_array_length(card_ids) BETWEEN 1 AND ${MAX_SHARED_CARDS}))`;

// Times are Unix milliseconds. A request expires independently of the grant it proposes.
export const OAUTH_TABLES = {
  oauth_clients: `CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('dcr', 'cimd')),
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris) AND json_array_length(redirect_uris) > 0),
    token_endpoint_auth_method TEXT NOT NULL CHECK (token_endpoint_auth_method = 'none'),
    allows_refresh INTEGER NOT NULL CHECK (allows_refresh IN (0, 1)),
    metadata TEXT NOT NULL CHECK (json_valid(metadata) AND json_type(metadata) = 'object'),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER CHECK (expires_at > created_at)
  ) STRICT, WITHOUT ROWID`,

  oauth_connections: `CREATE TABLE IF NOT EXISTS oauth_connections (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE RESTRICT,
    client_name TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    ${consent},
    card_ids ${selection} NOT NULL,
    member_id TEXT UNIQUE REFERENCES members (id) ON DELETE SET NULL,
    granted_by TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    approved_by TEXT REFERENCES members (id) ON DELETE SET NULL,
    grantor_proved_passkey INTEGER NOT NULL DEFAULT 0 CHECK (grantor_proved_passkey IN (0, 1)),
    state TEXT NOT NULL CHECK (state IN ('connected', 'expired', 'revoked')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    first_used_at INTEGER,
    last_used_at INTEGER,
    revoked_at INTEGER,
    revoked_reason TEXT
  ) STRICT, WITHOUT ROWID`,

  oauth_auth_requests: `CREATE TABLE IF NOT EXISTS oauth_auth_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    state_param TEXT,
    browser_hash ${digest("browser_hash")} NOT NULL,
    ${consent},
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
    initiator_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    initiator_passkey INTEGER NOT NULL DEFAULT 0 CHECK (initiator_passkey IN (0, 1)),
    approver_id TEXT REFERENCES members (id) ON DELETE SET NULL,
    approver_passkey INTEGER NOT NULL DEFAULT 0 CHECK (approver_passkey IN (0, 1)),
    ask_id TEXT REFERENCES asks (id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN (
      'proposed', 'waiting', 'approved_awaiting_return', 'code_issued', 'completed', 'denied', 'expired'
    )),
    card_ids ${selection},
    grant_expires_at INTEGER CHECK (grant_expires_at > created_at),
    review_hash TEXT,
    code_hash ${digest("code_hash")},
    code_issued_at INTEGER,
    code_expires_at INTEGER,
    code_redeemed_at INTEGER,
    connection_id TEXT REFERENCES oauth_connections (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    CHECK (status NOT IN ('approved_awaiting_return', 'code_issued', 'completed')
      OR (card_ids IS NOT NULL AND grant_expires_at IS NOT NULL))
  ) STRICT, WITHOUT ROWID`,

  oauth_tokens: `CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash ${digest("token_hash")} PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES oauth_connections (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    family_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    ${binding},
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
    rotated_at INTEGER,
    replaced_by ${digest("replaced_by")},
    revoked_at INTEGER
  ) STRICT, WITHOUT ROWID`,
};

export const OAUTH_INDEXES = [
  "CREATE INDEX IF NOT EXISTS oauth_clients_idle ON oauth_clients (last_used_at)",
  "CREATE INDEX IF NOT EXISTS oauth_auth_req_initiator ON oauth_auth_requests (initiator_id, status, expires_at)",
  `CREATE INDEX IF NOT EXISTS oauth_auth_req_expires ON oauth_auth_requests (expires_at)
    WHERE status NOT IN ('completed', 'denied', 'expired')`,
  "CREATE UNIQUE INDEX IF NOT EXISTS oauth_auth_req_code ON oauth_auth_requests (code_hash) WHERE code_hash IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS oauth_connections_state ON oauth_connections (state, expires_at)",
  "CREATE INDEX IF NOT EXISTS oauth_connections_grantor ON oauth_connections (granted_by, state)",
  "CREATE INDEX IF NOT EXISTS oauth_tokens_conn ON oauth_tokens (connection_id, kind) WHERE revoked_at IS NULL",
  "CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens (family_id) WHERE revoked_at IS NULL",
  "CREATE INDEX IF NOT EXISTS oauth_tokens_expires ON oauth_tokens (expires_at)",
];
