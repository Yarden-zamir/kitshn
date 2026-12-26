// Private, installation-local authority state. Exclude every table from export and restore.
// The migration owner installs these only after the compatible reader release.
/** What a login calls itself. An activation adds it, and `ADDITIONS` gives it to a kitshn that activated before. */
export const LOGIN_NAME = {
  when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_sessions'
    AND NOT EXISTS (SELECT 1 FROM pragma_table_info('auth_sessions') WHERE name='name')`,
  run: ["ALTER TABLE auth_sessions ADD COLUMN name TEXT NOT NULL DEFAULT 'Unknown device'"],
} as const;

/** Each call of a person that names no login looks for the one on its sign-in. */
export const LOGIN_DIGEST = {
  when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_sessions'
    AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='auth_sessions_digest')`,
  run: ["CREATE INDEX auth_sessions_digest ON auth_sessions(digest)"],
} as const;

export const identitySchema = [
  `CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY, handle_hash TEXT NOT NULL, digest TEXT NOT NULL,
    member TEXT NOT NULL, email TEXT NOT NULL, authority TEXT NOT NULL,
    issued INTEGER NOT NULL, expires INTEGER NOT NULL, device TEXT,
    active INTEGER NOT NULL CHECK(active IN (0,1)), UNIQUE(handle_hash,digest)
  )`,
  "CREATE UNIQUE INDEX current_login ON auth_sessions(handle_hash) WHERE active=1",
  "CREATE TABLE auth_signouts (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
  `CREATE TABLE verification_keys (
    id TEXT PRIMARY KEY, member TEXT NOT NULL, authority TEXT NOT NULL, method TEXT NOT NULL,
    material TEXT NOT NULL, counter INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE verification_challenges (
    nonce TEXT PRIMARY KEY, session TEXT NOT NULL, attempt TEXT NOT NULL, scope TEXT NOT NULL,
    issued INTEGER NOT NULL, expires INTEGER NOT NULL, purpose TEXT NOT NULL,
    UNIQUE(session,attempt,scope)
  )`,
  `CREATE TABLE verification_proofs (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, attempt TEXT NOT NULL, scope TEXT NOT NULL,
    method TEXT NOT NULL, key_id TEXT, digest TEXT, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
    reusable INTEGER NOT NULL, provider_issued INTEGER
  )`,
  "CREATE INDEX reusable_evidence ON verification_proofs(session,scope,expires) WHERE reusable=1",
  ...["auth_sessions", "auth_signouts", "verification_challenges", "verification_proofs"].map(
    (table) => `CREATE INDEX ${table}_expiry ON ${table}(expires)`,
  ),
  ...LOGIN_NAME.run,
  ...LOGIN_DIGEST.run,
] as const;
