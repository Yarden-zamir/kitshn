-- The same kitshn after its update to 3.0 (9ce3165ad759, 31 December 2026), which then made apps from a computer and deleted one.
-- Never edit it.
SELECT 1;
--
PRAGMA defer_foreign_keys = ON;
--
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
--
CREATE TABLE circles (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE resources (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE places (id TEXT PRIMARY KEY, x REAL NOT NULL, y REAL NOT NULL);
--
CREATE TABLE share_settings (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
      actor TEXT NOT NULL, summary TEXT NOT NULL, changes TEXT NOT NULL, undoes INTEGER, item_undo INTEGER, undo_source TEXT);
--
CREATE TABLE access_objects (key TEXT PRIMARY KEY, cf_id TEXT NOT NULL, body TEXT NOT NULL, tried TEXT NOT NULL, error TEXT, aud TEXT NOT NULL DEFAULT '');
--
CREATE TABLE machines (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE presence (id TEXT PRIMARY KEY, online INTEGER NOT NULL, last_seen INTEGER NOT NULL, os TEXT);
--
CREATE TABLE "v2_jobs" (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT, labels TEXT NOT NULL,
      command TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      actor TEXT NOT NULL, visitor TEXT NOT NULL, exit_code INTEGER, output TEXT NOT NULL, when_idle INTEGER NOT NULL DEFAULT 0);
--
CREATE TABLE join_codes (lookup TEXT PRIMARY KEY, machine_id TEXT NOT NULL, iv TEXT NOT NULL,
      sealed TEXT NOT NULL, expires_at INTEGER NOT NULL);
--
CREATE TABLE tunnel_objects (machine_id TEXT PRIMARY KEY, body TEXT NOT NULL, error TEXT, applied TEXT NOT NULL DEFAULT '', retry_at INTEGER NOT NULL DEFAULT 0);
--
CREATE TABLE live_sites (id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, name TEXT NOT NULL,
      address TEXT NOT NULL, target TEXT NOT NULL, dev INTEGER NOT NULL, up INTEGER NOT NULL, last_up INTEGER NOT NULL,
      state TEXT NOT NULL);
--
CREATE TABLE dns_objects (address TEXT PRIMARY KEY, record_id TEXT NOT NULL, content TEXT NOT NULL, error TEXT, retry_at INTEGER NOT NULL DEFAULT 0, card_id TEXT);
--
CREATE TABLE route_objects (address TEXT PRIMARY KEY, route_id TEXT NOT NULL, error TEXT, retry_at INTEGER NOT NULL DEFAULT 0);
--
CREATE TABLE deploys (id TEXT PRIMARY KEY, repo TEXT NOT NULL, environment TEXT NOT NULL,
      resource_id TEXT NOT NULL, address TEXT NOT NULL, script TEXT NOT NULL, starts_in TEXT, kind TEXT NOT NULL,
      sha TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, branch TEXT NOT NULL DEFAULT '', app TEXT NOT NULL DEFAULT 'static', machine_id TEXT, job_id INTEGER, compose_file TEXT, repo_id TEXT, addresses TEXT, worker TEXT, app_key TEXT NOT NULL DEFAULT 'app', reason TEXT, version_id TEXT, run_id TEXT, run_attempt TEXT, images TEXT, needs TEXT, origin TEXT, workflow TEXT, approved TEXT NOT NULL DEFAULT '[]', compose TEXT);
--
CREATE TABLE library (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, file_name TEXT,
      thread TEXT, machine TEXT, size INTEGER NOT NULL, content_type TEXT NOT NULL, created_at INTEGER NOT NULL,
      source TEXT UNIQUE, added_by TEXT, current_slot INTEGER NOT NULL DEFAULT 0, agent_tray INTEGER NOT NULL DEFAULT 0, previous_size INTEGER, previous_type TEXT);
--
CREATE TABLE library_deleted (source TEXT PRIMARY KEY);
--
CREATE TABLE stacks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE repos (repo_id TEXT PRIMARY KEY, name TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'allowed', 'blocked')), first_seen INTEGER NOT NULL, branch TEXT, allowed_by_client TEXT, allowed_by_name TEXT, checked_at INTEGER, gone_at INTEGER, workflow TEXT);
--
CREATE TABLE rekey_codes (lookup TEXT PRIMARY KEY, machine_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
--
CREATE TABLE icons (id TEXT PRIMARY KEY, type TEXT NOT NULL, hash TEXT NOT NULL, bytes BLOB NOT NULL, changed_at INTEGER NOT NULL DEFAULT 0);
--
CREATE TABLE worker_storage (card_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('kv', 'script')),
      name TEXT NOT NULL, cf_id TEXT NOT NULL, PRIMARY KEY (card_id, kind, name));
--
CREATE TABLE rollbacks (id TEXT PRIMARY KEY, steps TEXT NOT NULL, next INTEGER NOT NULL, state TEXT NOT NULL,
      actor TEXT NOT NULL, notes TEXT NOT NULL, job_id INTEGER);
--
CREATE TABLE library_addresses (kind TEXT NOT NULL, name TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (kind, name));
--
CREATE TABLE agent_sites (card_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, folder TEXT NOT NULL,
     address TEXT NOT NULL, circle TEXT, public INTEGER NOT NULL DEFAULT 0, agent_tray INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
     UNIQUE (client_id, folder));
--
CREATE TABLE old_addresses (address TEXT PRIMARY KEY, card_id TEXT NOT NULL, attached INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, going INTEGER NOT NULL DEFAULT 0);
--
CREATE TABLE uptime (card_id TEXT PRIMARY KEY, up INTEGER NOT NULL, failing_since INTEGER, since INTEGER NOT NULL);
--
CREATE TABLE uptime_changes (card_id TEXT NOT NULL, at INTEGER NOT NULL, up INTEGER NOT NULL, PRIMARY KEY (card_id, at));
--
CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, key TEXT NOT NULL,
     card_id TEXT, recipients TEXT NOT NULL, level TEXT NOT NULL, priority TEXT NOT NULL, title TEXT NOT NULL,
     text TEXT NOT NULL, actions TEXT NOT NULL, state TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER,
     snoozed_until INTEGER, episode TEXT NOT NULL);
--
CREATE TABLE notification_mutes (card_id TEXT NOT NULL, source TEXT NOT NULL, until INTEGER, PRIMARY KEY (card_id, source));
--
CREATE TABLE backups (run TEXT PRIMARY KEY, card TEXT NOT NULL, machine_id TEXT NOT NULL, at INTEGER NOT NULL,
      state TEXT NOT NULL, bytes INTEGER, added INTEGER, error TEXT, job_id INTEGER, sources TEXT,
      pause_ms INTEGER, repository TEXT);
--
CREATE TABLE backup_gone (card TEXT PRIMARY KEY, since INTEGER NOT NULL);
--
CREATE TABLE handovers (repo_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, repo TEXT NOT NULL,
     card_id TEXT NOT NULL UNIQUE, client_id TEXT NOT NULL, client_name TEXT NOT NULL, address TEXT NOT NULL,
     expires_at INTEGER NOT NULL, approved TEXT NOT NULL DEFAULT '[]');
--
CREATE TABLE repo_cards (repo_id TEXT NOT NULL, app_key TEXT NOT NULL, environment TEXT NOT NULL,
     card_id TEXT NOT NULL UNIQUE, PRIMARY KEY (repo_id, app_key, environment));
--
CREATE TABLE push_subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL UNIQUE,
     p256dh TEXT NOT NULL, auth TEXT NOT NULL, email TEXT NOT NULL, label TEXT NOT NULL, levels TEXT NOT NULL,
     quiet_start INTEGER, quiet_end INTEGER, time_zone TEXT, created_at INTEGER NOT NULL, last_ok_at INTEGER);
--
CREATE TABLE proposals (id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
      body TEXT NOT NULL, reason TEXT, labels TEXT NOT NULL, right_name TEXT NOT NULL, circle_id TEXT NOT NULL,
      shown TEXT NOT NULL, shown_hash TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER,
      decided_by TEXT, result TEXT, verified TEXT NOT NULL DEFAULT '[]', used_at INTEGER, credential TEXT NOT NULL DEFAULT '');
--
CREATE TABLE ask_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, machine_id TEXT NOT NULL,
      action TEXT NOT NULL, target TEXT NOT NULL, reason TEXT, labels TEXT NOT NULL, outcome TEXT NOT NULL,
      detail TEXT NOT NULL, verified TEXT NOT NULL DEFAULT '[]');
--
CREATE TABLE ask_labels (event_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);
--
CREATE TABLE github_installations (owner TEXT PRIMARY KEY, installation_id INTEGER NOT NULL);
--
CREATE TABLE pass_keys (kid TEXT PRIMARY KEY, private_jwk TEXT NOT NULL, public_jwk TEXT NOT NULL,
      created_at INTEGER NOT NULL, retired_at INTEGER);
--
CREATE TABLE bot_runs (repo_id TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, sha TEXT NOT NULL,
      run_id TEXT NOT NULL, at INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repo_id, pr, sha));
--
CREATE TABLE pass_audiences (address TEXT PRIMARY KEY, labels INTEGER NOT NULL, added_by TEXT, added_at INTEGER NOT NULL);
--
CREATE TABLE github_tokens (id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, repo TEXT NOT NULL,
      right_name TEXT NOT NULL, expires_at INTEGER NOT NULL, sealed TEXT NOT NULL);
--
CREATE TABLE notify_tokens (hash TEXT PRIMARY KEY, card_id TEXT NOT NULL, created_at INTEGER NOT NULL, pending TEXT);
--
CREATE TABLE forward_nonces (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL);
--
CREATE TABLE providers (machine_id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (machine_id, name));
--
CREATE TABLE forgotten_providers (machine_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (machine_id, name));
--
CREATE TABLE card_ends (id TEXT PRIMARY KEY, ends_at INTEGER NOT NULL, set_by TEXT);
--
CREATE TABLE "port_cards" (card_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, name TEXT NOT NULL UNIQUE, ports TEXT NOT NULL,
      door_ms INTEGER NOT NULL, srv TEXT, relay_id TEXT, v4 TEXT, v6 TEXT);
--
CREATE TABLE doors (card_id TEXT NOT NULL, person TEXT NOT NULL, address TEXT NOT NULL, opened_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL, seen_ip TEXT, PRIMARY KEY (card_id, person, address));
--
CREATE TABLE "port_records" (type TEXT NOT NULL, name TEXT NOT NULL, card_id TEXT NOT NULL, content TEXT NOT NULL,
      record_id TEXT NOT NULL, error TEXT, retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (type, name));
--
CREATE TABLE desired_state (kind TEXT NOT NULL, machine_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind, machine_id));
--
CREATE TABLE card_settings (card_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (card_id, key));
--
CREATE TABLE applied_state (machine_id TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (machine_id, key));
--
CREATE TABLE link_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL,
      target TEXT NOT NULL, kind TEXT NOT NULL, thread TEXT, name TEXT NOT NULL, cwd TEXT, outcome TEXT NOT NULL,
      exit_code INTEGER);
--
CREATE TABLE device_invites (lookup TEXT PRIMARY KEY, token_id TEXT NOT NULL UNIQUE, client_id TEXT NOT NULL,
      name TEXT NOT NULL, expires_at INTEGER NOT NULL, actor_id TEXT);
--
CREATE TABLE exec_runs (exec_id TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL, provider TEXT,
      command TEXT NOT NULL, cwd TEXT, thread TEXT, proposal_id TEXT, state TEXT NOT NULL, started_at INTEGER NOT NULL);
--
CREATE TABLE desired_revs (kind TEXT PRIMARY KEY, rev TEXT NOT NULL);
--
CREATE TABLE circles_before_actors (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE actors (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE deploy_instances (deploy_id TEXT NOT NULL, machine_id TEXT NOT NULL, address TEXT NOT NULL,
      job_id INTEGER, deferred INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (deploy_id, machine_id));
--
CREATE TABLE deploy_cards (resource_id TEXT PRIMARY KEY, newest_id TEXT NOT NULL, newest_state TEXT NOT NULL,
      newest_reason TEXT, deployed INTEGER NOT NULL, preview TEXT, repo_ids TEXT NOT NULL);
--
CREATE TABLE memberships (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE map_layout (id TEXT PRIMARY KEY, body TEXT NOT NULL);
--
CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    parent_room_id TEXT REFERENCES rooms (id) ON DELETE RESTRICT CHECK (parent_room_id != id),
    name TEXT NOT NULL) STRICT;
--
CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    place_id TEXT REFERENCES cards (id) ON DELETE RESTRICT,
    room_id TEXT NOT NULL DEFAULT 'private' REFERENCES rooms (id) ON DELETE RESTRICT,
    name TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', icon TEXT) STRICT;
--
CREATE TABLE members (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('leaf', 'set')),
    verifier TEXT,
    external_id TEXT,
    body TEXT NOT NULL CHECK (json_valid(body)), identity INTEGER NOT NULL DEFAULT 0
       CHECK (identity IN (0, 1) AND (identity = 0 OR kind = 'set')), managed_by TEXT
       CHECK (managed_by IS NULL OR (kind = 'set' AND identity = 0 AND json_valid(managed_by))),
    CHECK ((kind = 'leaf' AND verifier IS NOT NULL AND external_id IS NOT NULL)
      OR (kind = 'set' AND verifier IS NULL AND external_id IS NULL)),
    UNIQUE (verifier, external_id)
  ) STRICT;
--
CREATE TABLE member_edges (
    set_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    PRIMARY KEY (set_id, member_id),
    CHECK (set_id != member_id)
  ) STRICT;
--
CREATE TABLE wires (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('room', 'card')),
    target_id TEXT NOT NULL,
    who TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    level TEXT NOT NULL CHECK (level IN ('view', 'use', 'control')),
    ops TEXT CHECK (ops IS NULL OR (json_valid(ops) AND json_type(ops) = 'array')),
    needs_passkey INTEGER NOT NULL DEFAULT 0 CHECK (needs_passkey IN (0, 1)),
    -- CASCADE, not SET NULL: a Wire that loses its approver must not turn into one that runs at once.
    asks TEXT REFERENCES members (id) ON DELETE CASCADE,
    ends_at INTEGER
  , requirements_id TEXT REFERENCES wire_requirements(wire_id)
    CHECK(requirements_id IS NULL OR (requirements_id=id AND ops IS '[]' AND asks IS NULL AND needs_passkey=0))) STRICT;
--
CREATE TABLE ui_layout (scope TEXT PRIMARY KEY, body TEXT NOT NULL CHECK (json_valid(body))) STRICT;
--
CREATE TABLE changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    member TEXT NOT NULL,
    summary TEXT NOT NULL,
    patch TEXT NOT NULL CHECK (json_valid(patch)),
    undoes INTEGER REFERENCES changes (id) ON DELETE SET NULL
  , undo_blocked TEXT) STRICT;
--
CREATE TABLE asks (
    id TEXT PRIMARY KEY,
    caller TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    shape TEXT NOT NULL,
    target TEXT NOT NULL,
    spec TEXT NOT NULL CHECK (json_valid(spec)),
    args_hash TEXT NOT NULL,
    approver TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'expired')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
--
CREATE TABLE cf_objects (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    desired TEXT CHECK (desired IS NULL OR json_valid(desired)),
    applied TEXT CHECK (applied IS NULL OR json_valid(applied)),
    error TEXT,
    retry_at INTEGER,
    PRIMARY KEY (kind, key)
  ) STRICT;
--
CREATE TABLE "values" (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0, 1)), set_at INTEGER,
    PRIMARY KEY (card_id, key)
  ) STRICT;
--
CREATE TABLE plugin_kv (
    plugin_kind TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    blob BLOB NOT NULL,
    PRIMARY KEY (plugin_kind, scope_key)
  ) STRICT;
--
CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/x-icon', 'image/gif', 'image/jpeg', 'image/webp', 'image/svg+xml')),
    bytes BLOB NOT NULL CHECK (length(bytes) <= 102400)
  ) STRICT;
--
CREATE TABLE passes (
    hash TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    place_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    caller TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    op TEXT NOT NULL,
    key_thumbprint TEXT NOT NULL,
    spec TEXT NOT NULL CHECK (json_valid(spec)),
    spec_hash TEXT NOT NULL,
    context TEXT NOT NULL CHECK (json_valid(context)),
    expires_at INTEGER NOT NULL,
    used_nonce TEXT
  ) STRICT;
--
CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
--
CREATE TABLE "jobs" (
    id TEXT PRIMARY KEY,
    place_id TEXT REFERENCES cards (id) ON DELETE SET NULL,
    card_id TEXT REFERENCES cards (id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('deploy', 'backup', 'restore', 'teardown', 'exec.run', 'exec.ssh', 'exec.forward', 'action', 'ports.connect', 'session', 'rollback', 'restart')),
    caller TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'canceled', 'lost')),
    progress TEXT CHECK (progress IS NULL OR json_valid(progress)),
    summary TEXT,
    created_at INTEGER NOT NULL,
    exit_code INTEGER,
    signal TEXT,
    ended_at INTEGER,
    notify INTEGER NOT NULL DEFAULT 0 CHECK (notify IN (0, 1))
  ) STRICT;
--
CREATE TABLE offline_drops (
    id TEXT PRIMARY KEY,
    place_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL,
    sender TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('uploading', 'ready')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
--
CREATE TABLE card_links (
    from_card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    relation TEXT NOT NULL CHECK (relation IN ('uses', 'deploys', 'preview_of')),
    to_card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE RESTRICT,
    config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config) AND json_type(config) = 'object'),
    PRIMARY KEY (from_card_id, relation, to_card_id),
    CHECK (from_card_id != to_card_id)
  ) STRICT;
--
CREATE TABLE card_tags (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    tag TEXT NOT NULL CHECK (tag IN ('disabled', 'archived')),
    PRIMARY KEY (card_id, tag)
  ) STRICT;
--
CREATE TABLE capability_sync (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    capability TEXT NOT NULL,
    desired_version INTEGER,
    applied_version INTEGER,
    error TEXT,
    retry_at INTEGER, generation TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (card_id, capability)
  ) STRICT;
--
CREATE TABLE "action_schedules" (
    card_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    schedule TEXT,
    next_run_at INTEGER,
    trigger TEXT CHECK (trigger IS NULL OR trigger IN ('login', 'wake', 'webhook')),
    last_run_at INTEGER,
    last_job_id TEXT,
    last_outcome TEXT, last_status TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'failing')), last_checked_at INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0), last_error TEXT, told TEXT CHECK (told IS NULL OR json_valid(told)),
    PRIMARY KEY (card_id, action_name),
    CHECK ((schedule IS NULL) = (next_run_at IS NULL)),
    CHECK (schedule IS NOT NULL OR trigger IS NOT NULL)
  ) STRICT;
--
CREATE TABLE event_subscriptions (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('room', 'card')),
    subject_id TEXT NOT NULL,
    spec TEXT NOT NULL CHECK (json_valid(spec)) CHECK (json_type(spec) = 'object'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  , version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0), retired_at INTEGER) STRICT, WITHOUT ROWID;
--
CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES event_subscriptions (id) ON DELETE CASCADE,
    event_source TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event TEXT NOT NULL CHECK (json_valid(event)) CHECK (json_type(event) = 'object'),
    state TEXT NOT NULL CHECK (state IN ('pending', 'leased', 'succeeded', 'failed', 'dead', 'canceled', 'dropped')),
    attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    attempt_base INTEGER NOT NULL DEFAULT 0 CHECK (attempt_base >= 0 AND attempt_base <= attempt),
    snoozes INTEGER NOT NULL DEFAULT 0 CHECK (snoozes >= 0 AND attempt_base + snoozes <= attempt),
    place_id TEXT,
    last_place_id TEXT,
    lease_until INTEGER,
    next_at INTEGER,
    start_by INTEGER,
    checkpoint TEXT CHECK (checkpoint IS NULL OR json_valid(checkpoint)),
    causation_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
    concurrency_key TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, fallback INTEGER NOT NULL DEFAULT 0 CHECK (fallback IN (0, 1)), subscription_version INTEGER NOT NULL DEFAULT 1 CHECK (subscription_version > 0), target TEXT NOT NULL DEFAULT 'machine' CHECK (target IN ('machine', 'edge-op', 'edge-fallback')), attempts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attempts) AND json_type(attempts) = 'array'), receipt TEXT, command_id TEXT, parent_execution_id TEXT, debounce_key TEXT, throttle_key TEXT,
    UNIQUE (subscription_id, event_source, event_id),
    CHECK ((state = 'leased') = (lease_until IS NOT NULL)),
    CHECK (state != 'pending' OR next_at IS NOT NULL)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE job_causes (
    job_id TEXT PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth >= 0)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE value_expiry_state (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    last_warned_state TEXT NOT NULL CHECK (last_warned_state IN ('ok', 'expiring_window', 'expiring_24h', 'expired')),
    PRIMARY KEY (card_id, key)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE site_heads(card_id TEXT PRIMARY KEY, revision TEXT NOT NULL);
--
CREATE TABLE site_releases (
    revision TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    caller TEXT NOT NULL, request_id TEXT NOT NULL, manifest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('staging','activating','routing','cleanup','confirmed')),
    current INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL, files TEXT, activated TEXT, socket TEXT, routed_at INTEGER,data_ready INTEGER NOT NULL DEFAULT 0,
    UNIQUE(caller,card_id,request_id)
  );
--
CREATE TABLE command_receipts (
    scope TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    op TEXT NOT NULL,
    binding TEXT NOT NULL,
    accepted_at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('unknown','committed','confirmed')),
    result TEXT CHECK (result IS NULL OR json_valid(result))
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE card_icons (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    staged_at INTEGER NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
    bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 102400)
  ) STRICT;
--
CREATE TABLE client_connections (
    id TEXT PRIMARY KEY, entry TEXT NOT NULL, initiator TEXT NOT NULL,
    expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','waiting','approved','denied','revoked')),
    body TEXT NOT NULL CHECK(json_valid(body))
  );
--
CREATE TABLE site_drops (
    caller TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, request_id TEXT NOT NULL, card_id TEXT, room TEXT NOT NULL,
    audience TEXT NOT NULL, binding TEXT NOT NULL, principal TEXT NOT NULL, draft TEXT, ask_id TEXT, created INTEGER NOT NULL,
    PRIMARY KEY(caller,request_id)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE site_file_publications (
    card_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    staging TEXT,
    active TEXT,
    logical_key TEXT
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE public_pages (
    host TEXT PRIMARY KEY, card TEXT NOT NULL, stamp TEXT, id TEXT NOT NULL, until_ms INTEGER NOT NULL,
    prior TEXT NOT NULL DEFAULT '[]', keep_until INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK(state IN ('writing','live','closing','draining','closed')), due INTEGER
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE app_noes (
    app TEXT NOT NULL, asked TEXT NOT NULL,
    caller TEXT NOT NULL,
    request TEXT NOT NULL, by_member TEXT, at INTEGER NOT NULL, text TEXT NOT NULL,
    PRIMARY KEY (app,asked)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE oauth_auth_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    state_param TEXT,
    allows_refresh INTEGER NOT NULL CHECK (allows_refresh IN (0, 1)),
    code_challenge TEXT NOT NULL,
    initiator_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('proposed', 'code_issued', 'completed', 'denied', 'expired')),
    choice TEXT CHECK (choice IS NULL OR json_valid(choice)),
    proved_at INTEGER,
    opened_by TEXT CHECK (opened_by IS NULL OR json_valid(opened_by)),
    code_hash TEXT CHECK (length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
    connection_id TEXT REFERENCES oauth_connections (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    CHECK (status != 'code_issued' OR (choice IS NOT NULL AND code_hash IS NOT NULL))
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE oauth_connections (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    member_id TEXT UNIQUE REFERENCES members (id) ON DELETE SET NULL,
    granted_by TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('connected', 'expired', 'revoked')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    refresh_hash TEXT CHECK (length(refresh_hash) = 64 AND refresh_hash NOT GLOB '*[^0-9a-f]*'),
    renewed_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    last_used_at INTEGER,
    ended_at INTEGER,
    ended_reason TEXT,
    opened_by TEXT CHECK (opened_by IS NULL OR json_valid(opened_by)),
    CHECK (state = 'connected' OR refresh_hash IS NULL)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE commit_checks (
    run TEXT PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record)),
    due INTEGER
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE run_restarts (
    request TEXT PRIMARY KEY,
    run TEXT NOT NULL CHECK (json_valid(run)),
    restart TEXT NOT NULL CHECK (json_valid(restart)),
    due INTEGER GENERATED ALWAYS AS (json_extract(restart,'$.due')) VIRTUAL
  ) STRICT;
--
CREATE TABLE deploy_starts (
    card_id TEXT PRIMARY KEY, job TEXT NOT NULL, op TEXT NOT NULL, caller TEXT NOT NULL, plan TEXT NOT NULL, live TEXT, approval TEXT,
    state TEXT NOT NULL CHECK (state IN ('staging','activating')),
    upload TEXT, uploaded INTEGER NOT NULL DEFAULT 0, upload_ends INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
  ) STRICT;
--
CREATE TABLE "card_capabilities" (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN ('workload', 'place', 'repo', 'zone', 'values_meta', 'actions', 'data', 'hooks', 'expose', 'screen', 'view')
      OR (capability LIKE 'external:_%')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    config TEXT NOT NULL CHECK (json_valid(config)) CHECK (json_type(config) = 'object'),
    granted_by TEXT REFERENCES members (id) ON DELETE SET NULL,
    PRIMARY KEY (card_id, capability)
  ) STRICT;
--
CREATE TABLE member_generations (
    member TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, generation TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY, handle_hash TEXT NOT NULL, digest TEXT NOT NULL,
    member TEXT NOT NULL, email TEXT NOT NULL, authority TEXT NOT NULL,
    issued INTEGER NOT NULL, expires INTEGER NOT NULL, device TEXT,
    active INTEGER NOT NULL CHECK(active IN (0,1)), name TEXT NOT NULL DEFAULT 'Unknown device', UNIQUE(handle_hash,digest)
  );
--
CREATE TABLE auth_signouts (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
--
CREATE TABLE verification_keys (
    id TEXT PRIMARY KEY, member TEXT NOT NULL, authority TEXT NOT NULL, method TEXT NOT NULL,
    material TEXT NOT NULL, counter INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
  );
--
CREATE TABLE verification_challenges (
    nonce TEXT PRIMARY KEY, session TEXT NOT NULL, attempt TEXT NOT NULL, scope TEXT NOT NULL,
    issued INTEGER NOT NULL, expires INTEGER NOT NULL, purpose TEXT NOT NULL,
    UNIQUE(session,attempt,scope)
  );
--
CREATE TABLE verification_proofs (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, attempt TEXT NOT NULL, scope TEXT NOT NULL,
    method TEXT NOT NULL, key_id TEXT, digest TEXT, issued INTEGER NOT NULL, expires INTEGER NOT NULL,
    reusable INTEGER NOT NULL, provider_issued INTEGER
  );
--
CREATE TABLE request_parents (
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
  ) STRICT;
--
CREATE TABLE request_rows (
    parent TEXT NOT NULL REFERENCES request_parents(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    requirement TEXT NOT NULL CHECK (json_valid(requirement)),
    nonce TEXT NOT NULL,
    PRIMARY KEY (parent,id)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE request_answers (
    parent TEXT NOT NULL,
    row_id TEXT NOT NULL,
    principal TEXT,
    decision TEXT NOT NULL CHECK (json_valid(decision)),
    PRIMARY KEY (parent,row_id),
    FOREIGN KEY (parent,row_id) REFERENCES request_rows(parent,id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE request_receipts (
    parent TEXT PRIMARY KEY REFERENCES request_parents(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL CHECK (outcome IN ('committed','confirmed'))
  ) STRICT;
--
CREATE TABLE request_audiences (
    member TEXT NOT NULL, audience TEXT NOT NULL, PRIMARY KEY (member,audience)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE request_history (
    audience TEXT NOT NULL, expires_at INTEGER NOT NULL, id TEXT NOT NULL, failed INTEGER NOT NULL,
    PRIMARY KEY (audience,expires_at,id)
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE past_requests (
    id TEXT PRIMARY KEY, audience TEXT NOT NULL, expires_at INTEGER NOT NULL, closed_at INTEGER NOT NULL,
    page TEXT NOT NULL CHECK (json_valid(page))
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE request_prompts (
    parent TEXT NOT NULL, row_id TEXT NOT NULL, member TEXT NOT NULL, nonce TEXT NOT NULL,
    pending TEXT NOT NULL CHECK(json_valid(pending)), due INTEGER,
    PRIMARY KEY(parent,row_id,member),
    FOREIGN KEY(parent,row_id) REFERENCES request_rows(parent,id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
--
CREATE TABLE request_operation_refs (
  parent TEXT PRIMARY KEY REFERENCES request_parents(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  projection TEXT NOT NULL CHECK(json_valid(projection))
) STRICT;
--
CREATE TABLE sharing_receipts(
 owner TEXT NOT NULL, request_id TEXT NOT NULL, binding TEXT NOT NULL,
 parent TEXT UNIQUE, session TEXT, proposal TEXT, expires INTEGER NOT NULL,
 PRIMARY KEY(owner,request_id),
 CHECK((proposal IS NULL AND session IS NULL) OR
 (proposal IS NOT NULL AND json_valid(proposal) AND session IS NOT NULL AND parent IS NOT NULL))
 ) STRICT;
--
CREATE TABLE signed_check_receipts (
     issuer TEXT NOT NULL, jti TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
     provider TEXT NOT NULL, revision TEXT NOT NULL, binding TEXT NOT NULL, valid_until INTEGER NOT NULL, replay_until INTEGER NOT NULL,
     PRIMARY KEY (issuer, jti), CHECK (valid_until <= replay_until)
   ) STRICT, WITHOUT ROWID;
--
CREATE TABLE wire_requirements (
    wire_id TEXT PRIMARY KEY,
    scoped_ops TEXT CHECK(scoped_ops IS NULL OR (json_valid(scoped_ops) AND json_type(scoped_ops)='array')),
    conditions TEXT NOT NULL CHECK(json_valid(conditions) AND json_type(conditions)='array')
  ) STRICT;
--
CREATE TABLE trust_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL,
    default_age_ms INTEGER NOT NULL CHECK(default_age_ms>=0),
    providers TEXT NOT NULL CHECK(json_valid(providers) AND json_type(providers)='array')
  ) STRICT;
--
INSERT INTO "meta" ("key","value") VALUES ('schema_version','51');
--
INSERT INTO "meta" ("key","value") VALUES ('v3_schema_version','21');
--
INSERT INTO "meta" ("key","value") VALUES ('v3_imported_from_v2','1796256000000');
--
INSERT INTO "meta" ("key","value") VALUES ('v3_native_upgrade_v1','1796256000000');
--
INSERT INTO "meta" ("key","value") VALUES ('graph_revision','85D277E4AF0BA337BC1E491953F8CFE05A243774E1CC15F0A1D7F2E6821E6E0F3E8BE17EE43197CA9BB558169516F8F331AB521257A0FBAAD036D07A7B3B6A54823628EEA8B78B23FE266D961284E4DE');
--
INSERT INTO "meta" ("key","value") VALUES ('history_retention_due','1798809110209');
--
INSERT INTO "meta" ("key","value") VALUES ('alarm_settings','f_7jKWYPEv7uvgllmWoOd1C_dIIJIM29p75G6qBtN7U:1798780020000::1798722822882:85D277E4AF0BA337BC1E491953F8CFE05A243774E1CC15F0A1D7F2E6821E6E0F3E8BE17EE43197CA9BB558169516F8F331AB521257A0FBAAD036D07A7B3B6A54823628EEA8B78B23FE266D961284E4DE/off');
--
INSERT INTO "meta" ("key","value") VALUES ('operation_usage','{"since":"2026-12-31","cli:wire.set":"2026-12-31","ci:deploy.ensure_card":"2026-12-31","cli:ask.answer":"2026-12-31","ci:deploy.recipe_save":"2026-12-31","cli:card.create":"2026-12-31","cli:secrets.set":"2026-12-31","ci:stores.set_bindings":"2026-12-31","ci:stores.env":"2026-12-31","cli:room.create":"2026-12-31","ci:deploy.preview_ensure":"2026-12-31","cli:card.set_tags":"2026-12-31","cli:values.set":"2026-12-31","cli:actions.configure":"2026-12-31","cli:card.delete":"2026-12-31","cli:device.invite":"2026-12-31","cli:deploy.ensure_card":"2026-12-31","cli:wire.share":"2026-12-31"}');
--
INSERT INTO "meta" ("key","value") VALUES ('graph_snapshot','["raw-2","21","additions-2e0f9a78d9ae1051a25d888abc1104e6","85D277E4AF0BA337BC1E491953F8CFE05A243774E1CC15F0A1D7F2E6821E6E0F3E8BE17EE43197CA9BB558169516F8F331AB521257A0FBAAD036D07A7B3B6A54823628EEA8B78B23FE266D961284E4DE"]
{"members":[{"id":"a-4ef78497d823a38d","kind":"leaf","verifier":"person","external_id":"bob@example.com","body":"{\"name\":\"bob@example.com\"}","identity":0,"managed_by":null},{"id":"a-707bc831981164b7","kind":"leaf","verifier":"place","external_id":"m1","body":"{\"name\":\"box\"}","identity":0,"managed_by":null},{"id":"a-a6a7bece6f7fe06c","kind":"leaf","verifier":"person","external_id":"ana@example.com","body":"{\"name\":\"ana@example.com\"}","identity":0,"managed_by":null},{"id":"all:machines","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Machines\"}","identity":0,"managed_by":"{\"plugin\":\"kernel\",\"key\":\"machines\"}"},{"id":"all:members","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"All Members\"}","identity":0,"managed_by":"{\"plugin\":\"kernel\",\"key\":\"members\"}"},{"id":"all:people","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"People\"}","identity":0,"managed_by":"{\"plugin\":\"kernel\",\"key\":\"people\"}"},{"id":"all:repos","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Repos\"}","identity":0,"managed_by":"{\"plugin\":\"kernel\",\"key\":\"repos\"}"},{"id":"all:signed-in","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Anyone who signs in\"}","identity":0,"managed_by":"{\"plugin\":\"kernel\",\"key\":\"signed-in\"}"},{"id":"circle:friends","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"friends\"}","identity":0,"managed_by":null},{"id":"circle:owner","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Owner\"}","identity":0,"managed_by":null},{"id":"d6accea7-dbcf-f02e-f2a0-88ee6b84d26d","kind":"leaf","verifier":"person","external_id":"guest@example.net","body":"{\"name\":\"guest@example.net\",\"guest\":true}","identity":0,"managed_by":null},{"id":"everyone","kind":"leaf","verifier":"everyone","external_id":"everyone","body":"{\"name\":\"Everyone\"}","identity":0,"managed_by":null},{"id":"label:deploy","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Deploy machines\"}","identity":0,"managed_by":null},{"id":"place:arch-arm64","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"arm64\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"arch-arm64\"}"},{"id":"place:arch-x86_64","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"x86_64\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"arch-x86_64\"}"},{"id":"place:docker","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Docker\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"docker\"}"},{"id":"place:gpu","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"GPU\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"gpu\"}"},{"id":"place:os-linux","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Linux\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"os-linux\"}"},{"id":"place:os-macos","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"macOS\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"os-macos\"}"},{"id":"place:os-windows","kind":"set","verifier":null,"external_id":null,"body":"{\"name\":\"Windows\"}","identity":0,"managed_by":"{\"plugin\":\"place\",\"key\":\"os-windows\"}"},{"id":"repo:acme/api","kind":"leaf","verifier":"repo","external_id":"acme/api","body":"{\"name\":\"acme/api\"}","identity":0,"managed_by":null},{"id":"repo:acme/shop","kind":"leaf","verifier":"repo","external_id":"acme/shop","body":"{\"name\":\"acme/shop\"}","identity":0,"managed_by":null},{"id":"repo:acme/web","kind":"leaf","verifier":"repo","external_id":"acme/web","body":"{\"name\":\"acme/web\",\"repoId\":\"779\"}","identity":0,"managed_by":null},{"id":"view:list","kind":"leaf","verifier":"view","external_id":"kitshn:list","body":"{\"name\":\"View: List\"}","identity":0,"managed_by":null},{"id":"view:map","kind":"leaf","verifier":"view","external_id":"kitshn:map","body":"{\"name\":\"View: Map\"}","identity":0,"managed_by":null}],"edges":[{"set_id":"all:machines","member_id":"a-707bc831981164b7"},{"set_id":"all:members","member_id":"a-4ef78497d823a38d"},{"set_id":"all:members","member_id":"a-707bc831981164b7"},{"set_id":"all:members","member_id":"a-a6a7bece6f7fe06c"},{"set_id":"all:members","member_id":"repo:acme/api"},{"set_id":"all:members","member_id":"repo:acme/shop"},{"set_id":"all:members","member_id":"repo:acme/web"},{"set_id":"all:people","member_id":"a-4ef78497d823a38d"},{"set_id":"all:people","member_id":"a-a6a7bece6f7fe06c"},{"set_id":"all:repos","member_id":"repo:acme/api"},{"set_id":"all:repos","member_id":"repo:acme/shop"},{"set_id":"all:repos","member_id":"repo:acme/web"},{"set_id":"circle:friends","member_id":"a-4ef78497d823a38d"},{"set_id":"circle:friends","member_id":"a-707bc831981164b7"},{"set_id":"circle:owner","member_id":"a-a6a7bece6f7fe06c"}],"rooms":[{"id":"704309b9-7794-42ec-a1d7-fd7797226e29","parent_room_id":null,"name":"Team"},{"id":"circle:everyone","parent_room_id":null,"name":"Everyone"},{"id":"circle:friends","parent_room_id":null,"name":"friends"},{"id":"circle:owner","parent_room_id":null,"name":"Owner"},{"id":"kitshn","parent_room_id":null,"name":"kitshn"},{"id":"private","parent_room_id":null,"name":"Private"}],"caps":[{"card_id":"3afa440f-414e-48e6-8c5f-d6883fd87bdc","capability":"values_meta","version":1,"config":"{\"keys\":{}}","granted_by":null},{"card_id":"app-api-778-prod","capability":"workload","version":1,"config":"{\"name\":\"api\",\"status\":\"online\",\"address\":\"api.example.com\",\"script\":\"kitshn-app-api-778-prod\",\"hostnames\":[],\"v2\":{\"id\":\"app-api-778-prod\",\"kind\":\"site.worker\",\"name\":\"api\",\"addresses\":[\"api.example.com\"],\"status\":\"running\",\"group\":null,\"machine\":null},\"driver\":\"cf-worker\"}","granted_by":null},{"card_id":"app-desk-135f920d9db21de0","capability":"workload","version":1,"config":"{\"driver\":\"cf-worker\",\"status\":\"online\",\"appKey\":\"late\",\"hostnames\":[\"late.example.com\"],\"address\":\"late.example.com\",\"claim\":\"github:acme/desk\",\"script\":\"kitshn-app-desk-135f920d9db21de0\"}","granted_by":null},{"card_id":"app-desk-ab9495e5c5bda8cf","capability":"workload","version":1,"config":"{\"driver\":\"cf-worker\",\"status\":\"online\",\"appKey\":\"app\",\"hostnames\":[\"desk.example.com\"],\"address\":\"desk.example.com\",\"claim\":\"github:acme/desk\",\"script\":\"kitshn-app-desk-ab9495e5c5bda8cf\"}","granted_by":null},{"card_id":"app-notes-550ecbcbb13f1827","capability":"workload","version":1,"config":"{\"driver\":\"cf-worker\",\"status\":\"online\",\"appKey\":\"app\",\"hostnames\":[\"notes.example.com\"],\"address\":\"notes.example.com\",\"claim\":\"folder:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"script\":\"kitshn-app-notes-550ecbcbb13f1827\"}","granted_by":null},{"card_id":"app-shop-777-prod","capability":"workload","version":1,"config":"{\"name\":\"shop\",\"status\":\"online\",\"address\":\"shop.example.com\",\"project\":\"app-shop-777-prod\",\"v2\":{\"id\":\"app-shop-777-prod\",\"kind\":\"site.compose\",\"name\":\"shop\",\"addresses\":[\"shop.example.com\"],\"status\":\"running\",\"group\":null,\"machine\":\"m1\"},\"driver\":\"compose\"}","granted_by":null},{"card_id":"app-web-779-pr-4","capability":"workload","version":1,"config":"{\"hostnames\":[\"web-pr-4.example.com\"],\"address\":\"web-pr-4.example.com\",\"driver\":\"cf-worker\",\"status\":\"online\",\"script\":\"kitshn-app-web-779-pr-4\"}","granted_by":null},{"card_id":"app-web-779-prod","capability":"workload","version":1,"config":"{\"driver\":\"cf-worker\",\"status\":\"online\",\"appKey\":\"app\",\"hostnames\":[\"web.example.com\"],\"address\":\"web.example.com\",\"repoId\":\"779\",\"script\":\"kitshn-app-web-779-prod\",\"envBindings\":{}}","granted_by":null},{"card_id":"blog","capability":"external:kitshn2","version":1,"config":"{\"name\":\"blog\",\"status\":\"online\",\"address\":\"blog.example.com\",\"v2\":{\"id\":\"blog\",\"kind\":\"site.static\",\"name\":\"blog\",\"addresses\":[\"blog.example.com\"],\"status\":\"running\",\"group\":null,\"machine\":null},\"type\":\"site.static\"}","granted_by":null},{"card_id":"e638a850-aba4-4141-8910-14da3cfd5f00","capability":"actions","version":1,"config":"{\"hello\":{\"kind\":\"http\",\"title\":\"Say hello\",\"level\":\"use\",\"url\":\"https://api.example.net/hello\",\"method\":\"POST\",\"schedule\":\"7 5 * * *\",\"grantedBy\":\"a-a6a7bece6f7fe06c\"}}","granted_by":null},{"card_id":"e638a850-aba4-4141-8910-14da3cfd5f00","capability":"values_meta","version":1,"config":"{\"keys\":{}}","granted_by":null},{"card_id":"kitshn-admin","capability":"external:kitshn2","version":1,"config":"{\"name\":\"kitshn admin\",\"status\":\"online\",\"address\":\"kit.example.com\",\"v2\":{\"id\":\"kitshn-admin\",\"kind\":\"kitshn.admin\",\"name\":\"kitshn admin\",\"addresses\":[\"kit.example.com\"],\"status\":\"running\",\"group\":null,\"machine\":null},\"type\":\"kitshn.admin\"}","granted_by":null},{"card_id":"m1","capability":"place","version":2,"config":"{\"status\":\"online\",\"v2\":{\"id\":\"m1\",\"kind\":\"machine\",\"name\":\"box\",\"addresses\":[],\"status\":\"running\",\"group\":null,\"machine\":\"m1\"},\"machine\":{\"id\":\"m1\",\"name\":\"box\",\"order\":0,\"serviceTokenId\":\"st-m1\",\"clientId\":\"cid-m1\",\"tunnelId\":\"tun-m1\"},\"kind\":\"machine\"}","granted_by":null},{"card_id":"place-edge","capability":"place","version":1,"config":"{\"kind\":\"edge\",\"ingress\":\"tunnel\"}","granted_by":null},{"card_id":"screen-4a556e817e1e","capability":"screen","version":1,"config":"{\"tiles\":\"map\",\"start\":true}","granted_by":null}],"links":[{"from_card_id":"app-web-779-pr-4","relation":"preview_of","to_card_id":"app-web-779-prod","config":"{\"pr\":4,\"headRef\":\"topic\"}"}],"tags":[],"cards":[{"id":"3afa440f-414e-48e6-8c5f-d6883fd87bdc","place_id":null,"room_id":"private","name":"web keys","notes":"","icon":null},{"id":"app-api-778-prod","place_id":"place-edge","room_id":"circle:friends","name":"api","notes":"","icon":null},{"id":"app-desk-135f920d9db21de0","place_id":"place-edge","room_id":"private","name":"desk late","notes":"","icon":null},{"id":"app-desk-ab9495e5c5bda8cf","place_id":"place-edge","room_id":"private","name":"desk","notes":"","icon":null},{"id":"app-notes-550ecbcbb13f1827","place_id":"place-edge","room_id":"private","name":"notes","notes":"","icon":null},{"id":"app-shop-777-prod","place_id":"m1","room_id":"circle:friends","name":"shop","notes":"","icon":null},{"id":"app-web-779-pr-4","place_id":"place-edge","room_id":"private","name":"web pr-4","notes":"","icon":null},{"id":"app-web-779-prod","place_id":"place-edge","room_id":"private","name":"web","notes":"","icon":null},{"id":"blog","place_id":null,"room_id":"circle:everyone","name":"blog","notes":"","icon":null},{"id":"e638a850-aba4-4141-8910-14da3cfd5f00","place_id":null,"room_id":"private","name":"Old","notes":"","icon":null},{"id":"kitshn-admin","place_id":null,"room_id":"circle:owner","name":"kitshn admin","notes":"","icon":null},{"id":"m1","place_id":null,"room_id":"circle:friends","name":"box","notes":"","icon":null},{"id":"place-edge","place_id":null,"room_id":"private","name":"Cloudflare edge","notes":"","icon":null},{"id":"screen-4a556e817e1e","place_id":null,"room_id":"private","name":"Screen","notes":"","icon":null}],"wires":[{"id":"everyone:room:circle:everyone","target_kind":"room","target_id":"circle:everyone","who":"everyone","level":"view","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:room:friends","target_kind":"room","target_id":"circle:friends","who":"circle:friends","level":"use","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:room:owner","target_kind":"room","target_id":"circle:owner","who":"circle:owner","level":"control","ops":null,"needs_passkey":1,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"view:list","target_kind":"room","target_id":"kitshn","who":"view:list","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"view:map","target_kind":"room","target_id":"kitshn","who":"view:map","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:room:kitshn:owner","target_kind":"room","target_id":"kitshn","who":"circle:owner","level":"control","ops":null,"needs_passkey":1,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"e0f9dcdd-98da-425d-a0f1-a04ca89d173a","target_kind":"card","target_id":"3afa440f-414e-48e6-8c5f-d6883fd87bdc","who":"repo:acme/web","level":"view","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"3a8075cf-3fa0-4f97-bd87-677f6b87bf91","target_kind":"card","target_id":"app-api-778-prod","who":"repo:acme/api","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:app-desk-135f920d9db21de0:deploy:a-a6a7bece6f7fe06c","target_kind":"card","target_id":"app-desk-135f920d9db21de0","who":"a-a6a7bece6f7fe06c","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"4df6afac-bc85-4eb8-a061-0ac98cf3331e","target_kind":"card","target_id":"app-desk-ab9495e5c5bda8cf","who":"d6accea7-dbcf-f02e-f2a0-88ee6b84d26d","level":"view","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"efc6de06-859f-4a4c-ad32-756bb6ef098f","target_kind":"card","target_id":"app-desk-ab9495e5c5bda8cf","who":"a-4ef78497d823a38d","level":"use","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:app-desk-ab9495e5c5bda8cf:deploy:a-a6a7bece6f7fe06c","target_kind":"card","target_id":"app-desk-ab9495e5c5bda8cf","who":"a-a6a7bece6f7fe06c","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:app-notes-550ecbcbb13f1827:deploy:a-a6a7bece6f7fe06c","target_kind":"card","target_id":"app-notes-550ecbcbb13f1827","who":"a-a6a7bece6f7fe06c","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"52da97a8-5311-4e1e-9130-c80524a8e9c6","target_kind":"card","target_id":"app-shop-777-prod","who":"repo:acme/shop","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:app-web-779-pr-4:deploy:repo_acme_web","target_kind":"card","target_id":"app-web-779-pr-4","who":"repo:acme/web","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"a6291cbf-073d-47e5-8200-b06072bd0fe7","target_kind":"card","target_id":"app-web-779-prod","who":"a-4ef78497d823a38d","level":"view","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"w:app-web-779-prod:deploy:repo_acme_web","target_kind":"card","target_id":"app-web-779-prod","who":"repo:acme/web","level":"control","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"bce7a530-c6da-44bd-9eea-8446f2ece79b","target_kind":"card","target_id":"blog","who":"a-4ef78497d823a38d","level":"control","ops":null,"needs_passkey":0,"asks":"a-a6a7bece6f7fe06c","ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"9a08bcbe-4fcc-4534-bf89-c712fb8eebcf","target_kind":"card","target_id":"e638a850-aba4-4141-8910-14da3cfd5f00","who":"a-4ef78497d823a38d","level":"use","ops":null,"needs_passkey":0,"asks":null,"ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null},{"id":"fca0a9d1-ebbb-4f27-a2fb-b75d18452565","target_kind":"card","target_id":"place-edge","who":"all:members","level":"control","ops":"[\"domains.add\",\"domains.list\",\"storage.check\",\"storage.create_bucket\",\"storage.test\"]","needs_passkey":0,"asks":"circle:owner","ends_at":null,"requirements_id":null,"conditions":null,"scoped_ops":null}],"defaultAge":600000}');
--
INSERT INTO "meta" ("key","value") VALUES ('pages_known','1');
--
INSERT INTO "meta" ("key","value") VALUES ('page_owners','jbstgZdp6zuTZ8nSD6l58WaprcFyo_HzSPWt_ajf90w');
--
INSERT INTO "meta" ("key","value") VALUES ('v3_cf_access_apps','{"at":1798722714395,"apps":[],"kitshn":[]}');
--
INSERT INTO "meta" ("key","value") VALUES ('v3_cf_fresh_passkey','{"at":1798722714395,"id":null,"emails":null}');
--
INSERT INTO "meta" ("key","value") VALUES ('usage_state','{"v":1,"day":"2026-12-31","flushedAt":1798722714402,"local":[5,808,98,0],"cards":{},"ops":{"deploy.ensure_card":[2,398,54,0],"op.unknown":[3,384,42,0],"alarm.start":[0,26,2,0]},"causes":{"cli:deploy.ensure_card":[2,398,54,0],"cli:op.unknown":[3,384,42,0],"alarm:alarm.start":[0,26,2,0]},"cloud":null,"analytics":{"status":"unconfigured","message":null,"polledAt":null,"zones":"unconfigured","zonesMessage":null,"zonesPolledAt":null},"tiers":{},"samples":[[1798722714402,{"doRequests":5,"sqlRowsRead":808,"sqlRowsWritten":98},0]],"history":[],"cooldowns":{}}');
--
INSERT INTO "meta" ("key","value") VALUES ('stores_revision','5ddc3050-c619-446f-af88-1ad8e7e060a7');
--
INSERT INTO "meta" ("key","value") VALUES ('apps_deleted','2');
--
INSERT INTO "meta" ("key","value") VALUES ('default_shares','made');
--
INSERT INTO "meta" ("key","value") VALUES ('policy_epoch','EBD0A0F02829F21808CB512FFA868B6A');
--
INSERT INTO "meta" ("key","value") VALUES ('v3_additions','additions-2e0f9a78d9ae1051a25d888abc1104e6');
--
INSERT INTO "meta" ("key","value") VALUES ('lan-marked','additions-2e0f9a78d9ae1051a25d888abc1104e6');
--
INSERT INTO "meta" ("key","value") VALUES ('identity-projection-drain','125000');
--
INSERT INTO "meta" ("key","value") VALUES ('identity-switch','{"state":"on"}');
--
INSERT INTO "circles" ("id","body") VALUES ('owner','{"id":"owner","name":"Owner","color":"#6C5CE7","level":"control","members":[{"_tag":"actor","actorId":"a-a6a7bece6f7fe06c"}],"match":"any","needsPasskey":true,"endsAt":null,"x":0,"y":0,"r":360}');
--
INSERT INTO "circles" ("id","body") VALUES ('everyone','{"id":"everyone","name":"Everyone","color":"#7CFF8A","level":"view","members":[{"_tag":"everyone"}],"match":"any","needsPasskey":false,"endsAt":null,"x":760,"y":0,"r":260}');
--
INSERT INTO "circles" ("id","body") VALUES ('friends','{"id":"friends","name":"friends","color":"#7CFF8A","level":"use","members":[{"_tag":"actor","actorId":"a-4ef78497d823a38d"},{"_tag":"actor","actorId":"a-707bc831981164b7"}],"match":"any","needsPasskey":false,"endsAt":null,"x":-800,"y":0,"r":300}');
--
INSERT INTO "resources" ("id","body") VALUES ('kitshn-admin','{"id":"kitshn-admin","kind":"kitshn.admin","name":"kitshn admin","addresses":["kit.example.com"],"status":"running","group":null,"machine":null}');
--
INSERT INTO "resources" ("id","body") VALUES ('m1','{"id":"m1","kind":"machine","name":"box","addresses":[],"status":"running","group":null,"machine":"m1"}');
--
INSERT INTO "resources" ("id","body") VALUES ('app-shop-777-prod','{"id":"app-shop-777-prod","kind":"site.compose","name":"shop","addresses":["shop.example.com"],"status":"running","group":null,"machine":"m1"}');
--
INSERT INTO "resources" ("id","body") VALUES ('app-api-778-prod','{"id":"app-api-778-prod","kind":"site.worker","name":"api","addresses":["api.example.com"],"status":"running","group":null,"machine":null}');
--
INSERT INTO "resources" ("id","body") VALUES ('blog','{"id":"blog","kind":"site.static","name":"blog","addresses":["blog.example.com"],"status":"running","group":null,"machine":null}');
--
INSERT INTO "places" ("id","x","y") VALUES ('kitshn-admin',0,40);
--
INSERT INTO "places" ("id","x","y") VALUES ('m1',-1000,0);
--
INSERT INTO "places" ("id","x","y") VALUES ('app-shop-777-prod',-800,100);
--
INSERT INTO "places" ("id","x","y") VALUES ('app-api-778-prod',-800,-100);
--
INSERT INTO "places" ("id","x","y") VALUES ('blog',760,0);
--
INSERT INTO "machines" ("id","body") VALUES ('m1','{"id":"m1","name":"box","labels":[],"order":0,"serviceTokenId":"st-m1","clientId":"cid-m1","tunnelId":"tun-m1"}');
--
INSERT INTO "deploys" ("id","repo","environment","resource_id","address","script","starts_in","kind","sha","state","expires_at","branch","app","machine_id","job_id","compose_file","repo_id","addresses","worker","app_key","reason","version_id","run_id","run_attempt","images","needs","origin","workflow","approved","compose") VALUES ('d1','acme/shop','prod','app-shop-777-prod','shop.example.com','kitshn-app-shop-777-prod',NULL,'deploy','abc1234','done',1,'','compose',NULL,NULL,NULL,NULL,NULL,NULL,'app',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'[]',NULL);
--
INSERT INTO "deploys" ("id","repo","environment","resource_id","address","script","starts_in","kind","sha","state","expires_at","branch","app","machine_id","job_id","compose_file","repo_id","addresses","worker","app_key","reason","version_id","run_id","run_attempt","images","needs","origin","workflow","approved","compose") VALUES ('d2','acme/api','prod','app-api-778-prod','api.example.com','kitshn-app-api-778-prod',NULL,'deploy','abc1234','done',1,'','worker',NULL,NULL,NULL,NULL,NULL,NULL,'app',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'[]',NULL);
--
INSERT INTO "repos" ("repo_id","name","state","first_seen","branch","allowed_by_client","allowed_by_name","checked_at","gone_at","workflow") VALUES ('777','acme/shop','allowed',0,NULL,NULL,NULL,NULL,NULL,NULL);
--
INSERT INTO "repos" ("repo_id","name","state","first_seen","branch","allowed_by_client","allowed_by_name","checked_at","gone_at","workflow") VALUES ('778','acme/api','allowed',0,NULL,NULL,NULL,NULL,NULL,NULL);
--
INSERT INTO "actors" ("id","body") VALUES ('a-a6a7bece6f7fe06c','{"id":"a-a6a7bece6f7fe06c","name":"ana@example.com","credentials":[{"_tag":"login","email":"ana@example.com"}]}');
--
INSERT INTO "actors" ("id","body") VALUES ('a-4ef78497d823a38d','{"id":"a-4ef78497d823a38d","name":"bob@example.com","credentials":[{"_tag":"login","email":"bob@example.com"}]}');
--
INSERT INTO "actors" ("id","body") VALUES ('a-707bc831981164b7','{"id":"a-707bc831981164b7","name":"box","credentials":[{"_tag":"machine","machineId":"m1"}]}');
--
INSERT INTO "deploy_cards" ("resource_id","newest_id","newest_state","newest_reason","deployed","preview","repo_ids") VALUES ('app-shop-777-prod','d1','done',NULL,1,NULL,'[]');
--
INSERT INTO "deploy_cards" ("resource_id","newest_id","newest_state","newest_reason","deployed","preview","repo_ids") VALUES ('app-api-778-prod','d2','done',NULL,1,NULL,'[]');
--
INSERT INTO "rooms" ("id","parent_room_id","name") VALUES ('private',NULL,'Private');
--
INSERT INTO "rooms" ("id","parent_room_id","name") VALUES ('circle:everyone',NULL,'Everyone');
--
INSERT INTO "rooms" ("id","parent_room_id","name") VALUES ('circle:friends',NULL,'friends');
--
INSERT INTO "rooms" ("id","parent_room_id","name") VALUES ('circle:owner',NULL,'Owner');
--
INSERT INTO "rooms" ("id","parent_room_id","name") VALUES ('kitshn',NULL,'kitshn');
--
INSERT INTO "rooms" ("id","parent_room_id","name") VALUES ('704309b9-7794-42ec-a1d7-fd7797226e29',NULL,'Team');
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('m1',NULL,'circle:friends','box','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-api-778-prod','place-edge','circle:friends','api','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-shop-777-prod','m1','circle:friends','shop','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('blog',NULL,'circle:everyone','blog','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('kitshn-admin',NULL,'circle:owner','kitshn admin','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('place-edge',NULL,'private','Cloudflare edge','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-web-779-prod','place-edge','private','web','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('3afa440f-414e-48e6-8c5f-d6883fd87bdc',NULL,'private','web keys','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-web-779-pr-4','place-edge','private','web pr-4','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('e638a850-aba4-4141-8910-14da3cfd5f00',NULL,'private','Old','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('screen-4a556e817e1e',NULL,'private','Screen','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-desk-ab9495e5c5bda8cf','place-edge','private','desk','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-notes-550ecbcbb13f1827','place-edge','private','notes','',NULL);
--
INSERT INTO "cards" ("id","place_id","room_id","name","notes","icon") VALUES ('app-desk-135f920d9db21de0','place-edge','private','desk late','',NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('a-4ef78497d823a38d','leaf','person','bob@example.com','{"name":"bob@example.com"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('a-707bc831981164b7','leaf','place','m1','{"name":"box"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('a-a6a7bece6f7fe06c','leaf','person','ana@example.com','{"name":"ana@example.com"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('repo:acme/shop','leaf','repo','acme/shop','{"name":"acme/shop"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('repo:acme/api','leaf','repo','acme/api','{"name":"acme/api"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('circle:friends','set',NULL,NULL,'{"name":"friends"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('circle:owner','set',NULL,NULL,'{"name":"Owner"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('everyone','leaf','everyone','everyone','{"name":"Everyone"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('all:people','set',NULL,NULL,'{"name":"People"}',0,'{"plugin":"kernel","key":"people"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('all:machines','set',NULL,NULL,'{"name":"Machines"}',0,'{"plugin":"kernel","key":"machines"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('all:repos','set',NULL,NULL,'{"name":"Repos"}',0,'{"plugin":"kernel","key":"repos"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('all:signed-in','set',NULL,NULL,'{"name":"Anyone who signs in"}',0,'{"plugin":"kernel","key":"signed-in"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:os-macos','set',NULL,NULL,'{"name":"macOS"}',0,'{"plugin":"place","key":"os-macos"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:os-linux','set',NULL,NULL,'{"name":"Linux"}',0,'{"plugin":"place","key":"os-linux"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:os-windows','set',NULL,NULL,'{"name":"Windows"}',0,'{"plugin":"place","key":"os-windows"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:arch-arm64','set',NULL,NULL,'{"name":"arm64"}',0,'{"plugin":"place","key":"arch-arm64"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:arch-x86_64','set',NULL,NULL,'{"name":"x86_64"}',0,'{"plugin":"place","key":"arch-x86_64"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:docker','set',NULL,NULL,'{"name":"Docker"}',0,'{"plugin":"place","key":"docker"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('place:gpu','set',NULL,NULL,'{"name":"GPU"}',0,'{"plugin":"place","key":"gpu"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('label:deploy','set',NULL,NULL,'{"name":"Deploy machines"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('repo:acme/web','leaf','repo','acme/web','{"name":"acme/web","repoId":"779"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('all:members','set',NULL,NULL,'{"name":"All Members"}',0,'{"plugin":"kernel","key":"members"}');
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('view:map','leaf','view','kitshn:map','{"name":"View: Map"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('view:list','leaf','view','kitshn:list','{"name":"View: List"}',0,NULL);
--
INSERT INTO "members" ("id","kind","verifier","external_id","body","identity","managed_by") VALUES ('d6accea7-dbcf-f02e-f2a0-88ee6b84d26d','leaf','person','guest@example.net','{"name":"guest@example.net","guest":true}',0,NULL);
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('circle:friends','a-4ef78497d823a38d');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('circle:friends','a-707bc831981164b7');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('circle:owner','a-a6a7bece6f7fe06c');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:people','a-a6a7bece6f7fe06c');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:people','a-4ef78497d823a38d');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:machines','a-707bc831981164b7');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:repos','repo:acme/api');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:repos','repo:acme/shop');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:repos','repo:acme/web');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:members','a-a6a7bece6f7fe06c');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:members','a-4ef78497d823a38d');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:members','a-707bc831981164b7');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:members','repo:acme/api');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:members','repo:acme/shop');
--
INSERT INTO "member_edges" ("set_id","member_id") VALUES ('all:members','repo:acme/web');
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:room:friends','room','circle:friends','circle:friends','use',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:room:owner','room','circle:owner','circle:owner','control',NULL,1,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('everyone:room:circle:everyone','room','circle:everyone','everyone','view',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:room:kitshn:owner','room','kitshn','circle:owner','control',NULL,1,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('52da97a8-5311-4e1e-9130-c80524a8e9c6','card','app-shop-777-prod','repo:acme/shop','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('3a8075cf-3fa0-4f97-bd87-677f6b87bf91','card','app-api-778-prod','repo:acme/api','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:app-web-779-prod:deploy:repo_acme_web','card','app-web-779-prod','repo:acme/web','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('e0f9dcdd-98da-425d-a0f1-a04ca89d173a','card','3afa440f-414e-48e6-8c5f-d6883fd87bdc','repo:acme/web','view',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:app-web-779-pr-4:deploy:repo_acme_web','card','app-web-779-pr-4','repo:acme/web','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('a6291cbf-073d-47e5-8200-b06072bd0fe7','card','app-web-779-prod','a-4ef78497d823a38d','view',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('bce7a530-c6da-44bd-9eea-8446f2ece79b','card','blog','a-4ef78497d823a38d','control',NULL,0,'a-a6a7bece6f7fe06c',NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('9a08bcbe-4fcc-4534-bf89-c712fb8eebcf','card','e638a850-aba4-4141-8910-14da3cfd5f00','a-4ef78497d823a38d','use',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('view:map','room','kitshn','view:map','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('view:list','room','kitshn','view:list','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('fca0a9d1-ebbb-4f27-a2fb-b75d18452565','card','place-edge','all:members','control','["domains.add","domains.list","storage.check","storage.create_bucket","storage.test"]',0,'circle:owner',NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:app-desk-ab9495e5c5bda8cf:deploy:a-a6a7bece6f7fe06c','card','app-desk-ab9495e5c5bda8cf','a-a6a7bece6f7fe06c','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:app-notes-550ecbcbb13f1827:deploy:a-a6a7bece6f7fe06c','card','app-notes-550ecbcbb13f1827','a-a6a7bece6f7fe06c','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('4df6afac-bc85-4eb8-a061-0ac98cf3331e','card','app-desk-ab9495e5c5bda8cf','d6accea7-dbcf-f02e-f2a0-88ee6b84d26d','view',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('efc6de06-859f-4a4c-ad32-756bb6ef098f','card','app-desk-ab9495e5c5bda8cf','a-4ef78497d823a38d','use',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "wires" ("id","target_kind","target_id","who","level","ops","needs_passkey","asks","ends_at","requirements_id") VALUES ('w:app-desk-135f920d9db21de0:deploy:a-a6a7bece6f7fe06c','card','app-desk-135f920d9db21de0','a-a6a7bece6f7fe06c','control',NULL,0,NULL,NULL,NULL);
--
INSERT INTO "ui_layout" ("scope","body") VALUES ('map','{"cards":{"app-api-778-prod":{"x":-800,"y":-100},"app-shop-777-prod":{"x":-800,"y":100},"blog":{"x":760,"y":0},"kitshn-admin":{"x":0,"y":40},"m1":{"x":-1000,"y":0}},"rooms":{"circle:everyone":{"x":760,"y":0,"r":260,"color":"#7CFF8A"},"circle:friends":{"x":-800,"y":0,"r":300,"color":"#7CFF8A"},"circle:owner":{"x":0,"y":0,"r":360,"color":"#6C5CE7"}},"stacks":[]}');
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (1,1798722714325,'a-a6a7bece6f7fe06c','wire.set 52da97a8-5311-4e1e-9130-c80524a8e9c6 on card:app-shop-777-prod','[{"table":"wires","id":"52da97a8-5311-4e1e-9130-c80524a8e9c6","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (2,1798722714338,'a-a6a7bece6f7fe06c','wire.set 3a8075cf-3fa0-4f97-bd87-677f6b87bf91 on card:app-api-778-prod','[{"table":"wires","id":"3a8075cf-3fa0-4f97-bd87-677f6b87bf91","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (3,1798722714343,'repo:acme/web','member.repo acme/web','[{"table":"members","id":"repo:acme/web","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (4,1798722714360,'repo:acme/web','deploy.ensure_card app-web-779-prod','[{"table":"cards","id":"app-web-779-prod","before":null},{"table":"card_capabilities","id":"app-web-779-prod/workload","cardId":"app-web-779-prod","capability":"workload","before":null,"after":{"version":1,"config":{"driver":"cf-worker","status":"online","appKey":"app","hostnames":["web.example.com"],"address":"web.example.com","repoId":"779","script":"kitshn-app-web-779-prod"},"grantedBy":null}},{"table":"wires","id":"w:app-web-779-prod:deploy:repo_acme_web","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (5,1798722714411,'a-a6a7bece6f7fe06c','card.create values_meta 3afa440f-414e-48e6-8c5f-d6883fd87bdc in private','[{"table":"cards","id":"3afa440f-414e-48e6-8c5f-d6883fd87bdc","before":null},{"table":"card_capabilities","id":"3afa440f-414e-48e6-8c5f-d6883fd87bdc/values_meta","cardId":"3afa440f-414e-48e6-8c5f-d6883fd87bdc","capability":"values_meta","before":null,"after":{"version":1,"config":{"keys":{}},"grantedBy":null}}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (6,1798722714421,'a-a6a7bece6f7fe06c','wire.set e0f9dcdd-98da-425d-a0f1-a04ca89d173a on card:3afa440f-414e-48e6-8c5f-d6883fd87bdc','[{"table":"wires","id":"e0f9dcdd-98da-425d-a0f1-a04ca89d173a","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (7,1798722714432,'a-a6a7bece6f7fe06c','room.create Team','[{"table":"rooms","id":"704309b9-7794-42ec-a1d7-fd7797226e29","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (8,1798722714442,'a-a6a7bece6f7fe06c','wire.set a6291cbf-073d-47e5-8200-b06072bd0fe7 on card:app-web-779-prod','[{"table":"wires","id":"a6291cbf-073d-47e5-8200-b06072bd0fe7","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (9,1798722714444,'a-a6a7bece6f7fe06c','wire.set bce7a530-c6da-44bd-9eea-8446f2ece79b on card:blog','[{"table":"wires","id":"bce7a530-c6da-44bd-9eea-8446f2ece79b","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (10,1798722714464,'a-a6a7bece6f7fe06c','card.create values_meta e638a850-aba4-4141-8910-14da3cfd5f00 in private','[{"table":"cards","id":"e638a850-aba4-4141-8910-14da3cfd5f00","before":null},{"table":"card_capabilities","id":"e638a850-aba4-4141-8910-14da3cfd5f00/values_meta","cardId":"e638a850-aba4-4141-8910-14da3cfd5f00","capability":"values_meta","before":null,"after":{"version":1,"config":{"keys":{}},"grantedBy":null}}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (11,1798722714472,'a-a6a7bece6f7fe06c','actions.configure e638a850-aba4-4141-8910-14da3cfd5f00','[{"table":"card_capabilities","id":"e638a850-aba4-4141-8910-14da3cfd5f00/actions","cardId":"e638a850-aba4-4141-8910-14da3cfd5f00","capability":"actions","before":null,"after":{"version":1,"config":{"hello":{"kind":"http","title":"Say hello","level":"use","url":"https://api.example.net/hello","method":"POST","schedule":"7 5 * * *","grantedBy":"a-a6a7bece6f7fe06c"}},"grantedBy":null}}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (12,1798722714477,'a-a6a7bece6f7fe06c','wire.set 9a08bcbe-4fcc-4534-bf89-c712fb8eebcf on card:e638a850-aba4-4141-8910-14da3cfd5f00','[{"table":"wires","id":"9a08bcbe-4fcc-4534-bf89-c712fb8eebcf","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (13,1798722714482,'a-a6a7bece6f7fe06c','card.create values_meta 542b7624-b5a0-4925-bd78-82be7179d3f0 in private','[{"table":"cards","id":"542b7624-b5a0-4925-bd78-82be7179d3f0","before":null},{"table":"card_capabilities","id":"542b7624-b5a0-4925-bd78-82be7179d3f0/values_meta","cardId":"542b7624-b5a0-4925-bd78-82be7179d3f0","capability":"values_meta","before":null,"after":{"version":1,"config":{"keys":{}},"grantedBy":null}}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (14,1798722714486,'a-a6a7bece6f7fe06c','wire.set 89b4fc09-200f-42c6-bbc7-d0a9fe52c94c on card:542b7624-b5a0-4925-bd78-82be7179d3f0','[{"table":"wires","id":"89b4fc09-200f-42c6-bbc7-d0a9fe52c94c","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (15,1798722714490,'a-a6a7bece6f7fe06c','card.delete Gone 542b7624-b5a0-4925-bd78-82be7179d3f0','[{"table":"wires","id":"89b4fc09-200f-42c6-bbc7-d0a9fe52c94c","before":{"id":"89b4fc09-200f-42c6-bbc7-d0a9fe52c94c","targetKind":"card","targetId":"542b7624-b5a0-4925-bd78-82be7179d3f0","who":"a-4ef78497d823a38d","level":"view","ops":null,"needsPasskey":false,"asks":null,"endsAt":null}},{"table":"cards","id":"542b7624-b5a0-4925-bd78-82be7179d3f0","before":{"id":"542b7624-b5a0-4925-bd78-82be7179d3f0","placeId":null,"roomId":"private","name":"Gone","icon":null,"notes":"","links":[],"tags":[]}},{"table":"card_capabilities","id":"542b7624-b5a0-4925-bd78-82be7179d3f0/values_meta","cardId":"542b7624-b5a0-4925-bd78-82be7179d3f0","capability":"values_meta","before":{"version":1,"config":{"keys":{}},"grantedBy":null},"after":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (16,1798722822732,'a-a6a7bece6f7fe06c','deploy.ensure_card app-desk-ab9495e5c5bda8cf','[{"table":"cards","id":"app-desk-ab9495e5c5bda8cf","before":null},{"table":"card_capabilities","id":"app-desk-ab9495e5c5bda8cf/workload","cardId":"app-desk-ab9495e5c5bda8cf","capability":"workload","before":null,"after":{"version":1,"config":{"driver":"cf-worker","status":"online","appKey":"app","hostnames":["desk.example.com"],"address":"desk.example.com","claim":"github:acme/desk","script":"kitshn-app-desk-ab9495e5c5bda8cf"},"grantedBy":null}},{"table":"wires","id":"w:app-desk-ab9495e5c5bda8cf:deploy:a-a6a7bece6f7fe06c","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (17,1798722822764,'a-a6a7bece6f7fe06c','deploy.ensure_card app-notes-550ecbcbb13f1827','[{"table":"cards","id":"app-notes-550ecbcbb13f1827","before":null},{"table":"card_capabilities","id":"app-notes-550ecbcbb13f1827/workload","cardId":"app-notes-550ecbcbb13f1827","capability":"workload","before":null,"after":{"version":1,"config":{"driver":"cf-worker","status":"online","appKey":"app","hostnames":["notes.example.com"],"address":"notes.example.com","claim":"folder:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","script":"kitshn-app-notes-550ecbcbb13f1827"},"grantedBy":null}},{"table":"wires","id":"w:app-notes-550ecbcbb13f1827:deploy:a-a6a7bece6f7fe06c","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (18,1798722822777,'a-a6a7bece6f7fe06c','wire.share card:app-desk-ab9495e5c5bda8cf 1 d6accea7-dbcf-f02e-f2a0-88ee6b84d26d','[{"table":"members","id":"d6accea7-dbcf-f02e-f2a0-88ee6b84d26d","before":null,"guest":true},{"table":"wires","id":"4df6afac-bc85-4eb8-a061-0ac98cf3331e","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (19,1798722822824,'a-a6a7bece6f7fe06c','wire.share card:app-desk-ab9495e5c5bda8cf 1 a-4ef78497d823a38d','[{"table":"wires","id":"efc6de06-859f-4a4c-ad32-756bb6ef098f","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (20,1798722822843,'a-a6a7bece6f7fe06c','deploy.ensure_card app-desk-5b641f1986aeda5e','[{"table":"cards","id":"app-desk-5b641f1986aeda5e","before":null},{"table":"card_capabilities","id":"app-desk-5b641f1986aeda5e/workload","cardId":"app-desk-5b641f1986aeda5e","capability":"workload","before":null,"after":{"version":1,"config":{"driver":"cf-worker","status":"online","appKey":"spare","hostnames":[],"claim":"github:acme/desk","script":"kitshn-app-desk-5b641f1986aeda5e"},"grantedBy":null}},{"table":"wires","id":"w:app-desk-5b641f1986aeda5e:deploy:a-a6a7bece6f7fe06c","before":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (21,1798722822852,'a-a6a7bece6f7fe06c','card.delete desk spare app-desk-5b641f1986aeda5e','[{"table":"wires","id":"w:app-desk-5b641f1986aeda5e:deploy:a-a6a7bece6f7fe06c","before":{"id":"w:app-desk-5b641f1986aeda5e:deploy:a-a6a7bece6f7fe06c","targetKind":"card","targetId":"app-desk-5b641f1986aeda5e","who":"a-a6a7bece6f7fe06c","level":"control","ops":null,"needsPasskey":false,"asks":null,"endsAt":null}},{"table":"cards","id":"app-desk-5b641f1986aeda5e","before":{"id":"app-desk-5b641f1986aeda5e","placeId":"place-edge","roomId":"private","name":"desk spare","icon":null,"notes":"","links":[],"tags":[]}},{"table":"card_capabilities","id":"app-desk-5b641f1986aeda5e/workload","cardId":"app-desk-5b641f1986aeda5e","capability":"workload","before":{"version":1,"config":{"driver":"cf-worker","status":"online","appKey":"spare","hostnames":[],"claim":"github:acme/desk","script":"kitshn-app-desk-5b641f1986aeda5e"},"grantedBy":null},"after":null}]',NULL,NULL);
--
INSERT INTO "changes" ("id","at","member","summary","patch","undoes","undo_blocked") VALUES (22,1798722822869,'a-a6a7bece6f7fe06c','deploy.ensure_card app-desk-135f920d9db21de0','[{"table":"cards","id":"app-desk-135f920d9db21de0","before":null},{"table":"card_capabilities","id":"app-desk-135f920d9db21de0/workload","cardId":"app-desk-135f920d9db21de0","capability":"workload","before":null,"after":{"version":1,"config":{"driver":"cf-worker","status":"online","appKey":"late","hostnames":["late.example.com"],"address":"late.example.com","claim":"github:acme/desk","script":"kitshn-app-desk-135f920d9db21de0"},"grantedBy":null}},{"table":"wires","id":"w:app-desk-135f920d9db21de0:deploy:a-a6a7bece6f7fe06c","before":null}]',NULL,NULL);
--
INSERT INTO "asks" ("id","caller","shape","target","spec","args_hash","approver","state","created_at","expires_at") VALUES ('3ba05484-22a7-488a-bdda-2342d7039479','repo:acme/web','deploy.ensure_card','room:private','{"op":"deploy.ensure_card","text":"deploy.ensure_card app-web-779-prod: create Worker app \"app\" in Room Private (private), hostnames: web.example.com","requirements":[{"targetKind":"room","targetId":"private","level":"control","op":"deploy.ensure_card"}],"pending":[{"requirement":{"targetKind":"room","targetId":"private","level":"control","op":"deploy.ensure_card"},"needsPasskey":false}],"usedAt":1798722714360.0,"oneUse":true,"callerPasskey":false,"askable":[],"review":"e3e1a6fd4822dd81cde1e1e5b30a825ffeb04e560f07889d486c3e0117225e8a","effects":["Create Worker app \"app\" at web.example.com.","Give the deployer permanent control of the new card."],"kinds":["change","change"],"undo":"call","access":"forever","intent":null,"requestedDuration":"once","deploy":{"roomId":"private","missingRoom":null,"wires":[],"envSummary":[]},"repoRun":{"repo":"acme/web","repoId":"779","runId":"9779","attempt":1},"app":"779:app","newApp":{"owner":true,"asked":"03070f5355d2f9e922cb8dec208fe21b5708efb3dd27644875af48214716962d","text":"deploy.ensure_card app-web-779-prod: create Worker app \"app\", hostnames: web.example.com","known":"acme/web has no app here yet. Check that the name is yours. Its GitHub number is 779."},"answer":{"by":"a-a6a7bece6f7fe06c","at":1798722714353,"passkey":true,"passkeyAt":1798722714000,"requirements":[{"targetKind":"room","targetId":"private","level":"control","op":"deploy.ensure_card"}],"review":"6cda9e97fe654549a8da2c073991ed199680367db782de370b5001e9faa005e8","targetScope":"card","opScope":"op","grants":[{"id":"w:app-web-779-prod:deploy:repo_acme_web","targetKind":"card","targetId":"app-web-779-prod","who":"repo:acme/web","endsAt":null,"revision":"27ac52aac48c1de5ef581d07a4af6ebb2d53273faf35f1a7983a0a57e0eecd32"}],"existing":["w:room:kitshn:owner"],"duration":"once","wires":[]},"restart":{"until":1798726314353,"attempt":2,"started":true}}','24355dc9bfed0d17836ddcb9a77503d14b1616c059b36336dc915273efda58c5','circle:owner','approved',1798722714346,1798809114346);
--
INSERT INTO "asks" ("id","caller","shape","target","spec","args_hash","approver","state","created_at","expires_at") VALUES ('0cf777b8-2ded-4f7b-bce3-ac25546455d5','a-4ef78497d823a38d','card.set_tags','card:blog','{"op":"card.set_tags","text":"set the tags of the card blog to archived","spots":[{"at":25,"length":4,"is":"card"}],"inputs":true,"requirements":[{"targetKind":"card","targetId":"blog","level":"control","op":"card.set_tags"}],"pending":[{"requirement":{"targetKind":"card","targetId":"blog","level":"control","op":"card.set_tags"},"needsPasskey":false}],"usedAt":null,"oneUse":false,"callerPasskey":false,"review":"86c90d4a235a58c1717e9a6a8819ce2865e1e72c8fbb403e3a23959dd83378ba","effects":[],"kinds":[],"undo":"history","access":"none","intent":null,"requestedDuration":"once","answer":null}','c9864a848fe5749a28a8aabb5b1742e65a9da2f8a09ab7991ea61402c576c620','a-a6a7bece6f7fe06c','pending',1798722714451,1798809114451);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-web-779-prod:people-passkey','{"name":"kitshn app-web-779-prod people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}}','{"id":"access_policy-1","aud":"","body":{"name":"kitshn app-web-779-prod people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_app','app-web-779-prod:web.example.com','{"name":"kitshn web.example.com","type":"self_hosted","domain":"web.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policyKeys":["app-web-779-prod:people","app-web-779-prod:people-passkey"]}','{"id":"access_app-2","aud":"aud-2","body":{"name":"kitshn web.example.com","type":"self_hosted","domain":"web.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policies":[{"id":"access_policy-6","precedence":1},{"id":"access_policy-1","precedence":2}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('dns','web.example.com','{"zoneId":"zone-1","type":"AAAA","name":"web.example.com","content":"100::","proxied":true,"comment":"kitshn"}','{"id":"dns-4","aud":"","body":{"zoneId":"zone-1","type":"AAAA","name":"web.example.com","content":"100::","proxied":true,"comment":"kitshn"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('worker_route','web.example.com','{"zoneId":"zone-1","pattern":"web.example.com/*","script":"kitshn-app-web-779-prod"}','{"id":"worker_route-3","aud":"","body":{"zoneId":"zone-1","pattern":"web.example.com/*","script":"kitshn-app-web-779-prod"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-web-779-pr-4:people-passkey','{"name":"kitshn app-web-779-pr-4 people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}}','{"id":"access_policy-5","aud":"","body":{"name":"kitshn app-web-779-pr-4 people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-web-779-prod:people','{"name":"kitshn app-web-779-prod people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"bob@example.com"}}]}','{"id":"access_policy-6","aud":"","body":{"name":"kitshn app-web-779-prod people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"bob@example.com"}}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_app','app-web-779-pr-4:web-pr-4.example.com','{"name":"kitshn web-pr-4.example.com","type":"self_hosted","domain":"web-pr-4.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policyKeys":["app-web-779-pr-4:people-passkey"]}','{"id":"access_app-7","aud":"aud-7","body":{"name":"kitshn web-pr-4.example.com","type":"self_hosted","domain":"web-pr-4.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policies":[{"id":"access_policy-5","precedence":1}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('dns','web-pr-4.example.com','{"zoneId":"zone-1","type":"AAAA","name":"web-pr-4.example.com","content":"100::","proxied":true,"comment":"kitshn"}','{"id":"dns-10","aud":"","body":{"zoneId":"zone-1","type":"AAAA","name":"web-pr-4.example.com","content":"100::","proxied":true,"comment":"kitshn"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('worker_route','web-pr-4.example.com','{"zoneId":"zone-1","pattern":"web-pr-4.example.com/*","script":"kitshn-app-web-779-pr-4"}','{"id":"worker_route-9","aud":"","body":{"zoneId":"zone-1","pattern":"web-pr-4.example.com/*","script":"kitshn-app-web-779-pr-4"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-desk-ab9495e5c5bda8cf:people','{"name":"kitshn app-desk-ab9495e5c5bda8cf people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}},{"email":{"email":"bob@example.com"}},{"email":{"email":"guest@example.net"}}]}','{"id":"access_policy-1","aud":"","body":{"name":"kitshn app-desk-ab9495e5c5bda8cf people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}},{"email":{"email":"bob@example.com"}},{"email":{"email":"guest@example.net"}}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-desk-ab9495e5c5bda8cf:people-passkey','{"name":"kitshn app-desk-ab9495e5c5bda8cf people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}}','{"id":"access_policy-2","aud":"","body":{"name":"kitshn app-desk-ab9495e5c5bda8cf people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-notes-550ecbcbb13f1827:people','{"name":"kitshn app-notes-550ecbcbb13f1827 people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}]}','{"id":"access_policy-3","aud":"","body":{"name":"kitshn app-notes-550ecbcbb13f1827 people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-notes-550ecbcbb13f1827:people-passkey','{"name":"kitshn app-notes-550ecbcbb13f1827 people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}}','{"id":"access_policy-4","aud":"","body":{"name":"kitshn app-notes-550ecbcbb13f1827 people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_app','app-desk-ab9495e5c5bda8cf:desk.example.com','{"name":"kitshn desk.example.com","type":"self_hosted","domain":"desk.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policyKeys":["app-desk-ab9495e5c5bda8cf:people","app-desk-ab9495e5c5bda8cf:people-passkey"]}','{"id":"access_app-5","aud":"aud-5","body":{"name":"kitshn desk.example.com","type":"self_hosted","domain":"desk.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policies":[{"id":"access_policy-1","precedence":1},{"id":"access_policy-2","precedence":2}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_app','app-notes-550ecbcbb13f1827:notes.example.com','{"name":"kitshn notes.example.com","type":"self_hosted","domain":"notes.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policyKeys":["app-notes-550ecbcbb13f1827:people","app-notes-550ecbcbb13f1827:people-passkey"]}','{"id":"access_app-6","aud":"aud-6","body":{"name":"kitshn notes.example.com","type":"self_hosted","domain":"notes.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policies":[{"id":"access_policy-3","precedence":1},{"id":"access_policy-4","precedence":2}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('dns','desk.example.com','{"zoneId":"zone-1","type":"AAAA","name":"desk.example.com","content":"100::","proxied":true,"comment":"kitshn"}','{"id":"dns-11","aud":"","body":{"zoneId":"zone-1","type":"AAAA","name":"desk.example.com","content":"100::","proxied":true,"comment":"kitshn"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('dns','notes.example.com','{"zoneId":"zone-1","type":"AAAA","name":"notes.example.com","content":"100::","proxied":true,"comment":"kitshn"}','{"id":"dns-12","aud":"","body":{"zoneId":"zone-1","type":"AAAA","name":"notes.example.com","content":"100::","proxied":true,"comment":"kitshn"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('worker_route','desk.example.com','{"zoneId":"zone-1","pattern":"desk.example.com/*","script":"kitshn-app-desk-ab9495e5c5bda8cf"}','{"id":"worker_route-9","aud":"","body":{"zoneId":"zone-1","pattern":"desk.example.com/*","script":"kitshn-app-desk-ab9495e5c5bda8cf"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('worker_route','notes.example.com','{"zoneId":"zone-1","pattern":"notes.example.com/*","script":"kitshn-app-notes-550ecbcbb13f1827"}','{"id":"worker_route-10","aud":"","body":{"zoneId":"zone-1","pattern":"notes.example.com/*","script":"kitshn-app-notes-550ecbcbb13f1827"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-desk-135f920d9db21de0:people','{"name":"kitshn app-desk-135f920d9db21de0 people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}]}','{"id":"access_policy-13","aud":"","body":{"name":"kitshn app-desk-135f920d9db21de0 people","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_policy','app-desk-135f920d9db21de0:people-passkey','{"name":"kitshn app-desk-135f920d9db21de0 people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}}','{"id":"access_policy-14","aud":"","body":{"name":"kitshn app-desk-135f920d9db21de0 people-passkey","require":[],"exclude":[],"decision":"allow","include":[{"email":{"email":"ana@example.com"}}],"mfa_config":{"allowed_authenticators":["biometrics","security_key"],"session_duration":"24h"}},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('access_app','app-desk-135f920d9db21de0:late.example.com','{"name":"kitshn late.example.com","type":"self_hosted","domain":"late.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policyKeys":["app-desk-135f920d9db21de0:people","app-desk-135f920d9db21de0:people-passkey"]}','{"id":"access_app-16","aud":"aud-16","body":{"name":"kitshn late.example.com","type":"self_hosted","domain":"late.example.com","session_duration":"24h","same_site_cookie_attribute":"lax","policies":[{"id":"access_policy-13","precedence":1},{"id":"access_policy-14","precedence":2}]},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('dns','late.example.com','{"zoneId":"zone-1","type":"AAAA","name":"late.example.com","content":"100::","proxied":true,"comment":"kitshn"}','{"id":"dns-18","aud":"","body":{"zoneId":"zone-1","type":"AAAA","name":"late.example.com","content":"100::","proxied":true,"comment":"kitshn"},"revoke":false}',NULL,NULL);
--
INSERT INTO "cf_objects" ("kind","key","desired","applied","error","retry_at") VALUES ('worker_route','late.example.com','{"zoneId":"zone-1","pattern":"late.example.com/*","script":"kitshn-app-desk-135f920d9db21de0"}','{"id":"worker_route-17","aud":"","body":{"zoneId":"zone-1","pattern":"late.example.com/*","script":"kitshn-app-desk-135f920d9db21de0"},"revoke":false}',NULL,NULL);
--
INSERT INTO "values" ("card_id","key","value","encrypted","set_at") VALUES ('3afa440f-414e-48e6-8c5f-d6883fd87bdc','API_KEY','v1.H+mCESWGew01XHyk.i6yD/s/5aF34XlbISn2pv/HcYGj0h6LO',1,NULL);
--
INSERT INTO "values" ("card_id","key","value","encrypted","set_at") VALUES ('e638a850-aba4-4141-8910-14da3cfd5f00','COLOR','blue',0,NULL);
--
INSERT INTO "plugin_kv" ("plugin_kind","scope_key","blob") VALUES ('deploy-recipe','779',X'7b227265706f4964223a22373739222c227265706f223a2261636d652f776562222c2263757272656e74223a7b22736f75726365223a7b22636f6d6d6974223a2261626331323334222c22736861323536223a2266666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666666227d2c22696e70757473223a7b227a6f6e65223a226578616d706c652e636f6d222c227a6f6e6573223a5b226578616d706c652e636f6d225d2c227265706f223a7b226f776e6572223a2261636d65222c226e616d65223a22776562222c22736c7567223a22776562227d7d2c2261707073223a7b22617070223a7b2263662d617070223a7b226d61696e223a22776f726b65722e7473222c22636f6d7061746962696c69747944617465223a22323032362d31322d3031222c22686f73746e616d65223a227765622e6578616d706c652e636f6d227d2c22656e76223a7b224150495f4b4559223a7b226b696e64223a22736563726574227d7d2c227072657669657773223a7b22686f73746e616d65223a227765622d70722d7b70727d2e6578616d706c652e636f6d227d7d7d2c226361726473223a7b22617070223a226170702d7765622d3737392d70726f64227d2c226174223a313739383732323731343430367d2c2270726576696f7573223a6e756c6c7d');
--
INSERT INTO "plugin_kv" ("plugin_kind","scope_key","blob") VALUES ('deploy-recipe-card','app-web-779-prod',X'373739');
--
INSERT INTO "plugin_kv" ("plugin_kind","scope_key","blob") VALUES ('device-invites','37812780a6934c3ea66cbc8ba8e2b768f1ea98562af0f1e0d739202145203bd4',X'7b226e616d65223a2270686f6e65222c226d656d6265725365744964223a22636972636c653a6f776e6572222c22637265617465644279223a22612d61366137626563653666376665303663222c22657870697265734174223a313739383732333631343439367d');
--
INSERT INTO "secrets" ("name","value") VALUES ('session-relay-token','v1.g/0rlPVtPunwsN+p.BzhUC1eWPPHZy55vQDDX6gxafL7N9nsLUkMVuFL1hLFcfaHa5e7QgsDybMwdxZx07wxqcqGhXgiZDewi/DzztnBkzBn6Lk58jSVMFbgj7/RZjuY=');
--
INSERT INTO "card_links" ("from_card_id","relation","to_card_id","config") VALUES ('app-web-779-pr-4','preview_of','app-web-779-prod','{"pr":4,"headRef":"topic"}');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('app-api-778-prod','workload',1,1,NULL,NULL,'');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('app-shop-777-prod','workload',1,1,NULL,NULL,'');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('blog','external:kitshn2',1,1,NULL,NULL,'');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('kitshn-admin','external:kitshn2',1,1,NULL,NULL,'');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('m1','place',1,1,NULL,NULL,'');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('app-web-779-prod','workload',1,1,NULL,NULL,'9e773bab-24c3-4236-acf8-52c6675e9797');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('e638a850-aba4-4141-8910-14da3cfd5f00','actions',1,1,NULL,NULL,'ff0d0986-a0ea-4c64-8f06-c587b1eee679');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('app-desk-ab9495e5c5bda8cf','workload',1,1,NULL,NULL,'c07797f0-1341-4be7-a4ba-e92f4e6dfead');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('app-notes-550ecbcbb13f1827','workload',1,1,NULL,NULL,'634218b1-9204-473c-bd00-45773c0154c7');
--
INSERT INTO "capability_sync" ("card_id","capability","desired_version","applied_version","error","retry_at","generation") VALUES ('app-desk-135f920d9db21de0','workload',1,1,NULL,NULL,'7ed8a5e1-b312-4422-94b6-f08bac0196a3');
--
INSERT INTO "action_schedules" ("card_id","action_name","schedule","next_run_at","trigger","last_run_at","last_job_id","last_outcome","last_status","last_checked_at","consecutive_failures","last_error","told") VALUES ('e638a850-aba4-4141-8910-14da3cfd5f00','hello','7 5 * * *',1798780020000,NULL,NULL,NULL,NULL,NULL,NULL,0,NULL,NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('0f6179bddc66166398651508f1dd1c5ef128e542e853f1bce5e9f3c9d0480fb6','79691728-e498-4496-9425-9eed761bbd0c','wire.set','422678814df68bcdc720cc96ae5faf0f0ddbfd88f75ab64041d6f546518568ef',1798722714338,'confirmed','{"wireId":"3a8075cf-3fa0-4f97-bd87-677f6b87bf91","changeId":"2"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('10b06431d8a2041b872d609075dfdc3a15d8f930aa88b5f4c6ba3b3fdc0063ad','4ed2c72c-25a2-4083-b821-0e3946aa5f08','deploy.ensure_card','ac0eb5befa1de8746abac6c899a47032c21d05ea23dcd0936f7454172fe20bdb',1798722822720,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('16d8d65e6817184eecefbfdafdb3416fdfcae2cd7edb26870863969489fadb82','3ad4e47a-8a2c-4280-8b4e-9bbd2b38f4fa','wire.set','a877a2c84481568a92d28e84c534dbb140c0930457ddea60d111fd6cbc6b9f83',1798722714325,'confirmed','{"wireId":"52da97a8-5311-4e1e-9130-c80524a8e9c6","changeId":"1"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('24c901f50ea61a20e33a5bced691b58c026b564cc72561275b8e3f8cbf1c53b2','280b4da2-473b-43fa-9a84-ea34d3ebe3a5','wire.set','d012c504a365f2e761192e2726f17b4e003b006a9a686fc9db00c79b682e9fa9',1798722714444,'confirmed','{"wireId":"bce7a530-c6da-44bd-9eea-8446f2ece79b","changeId":"9"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('34f38fe99c3e4cb3602b0bcbffd30e37ef11c3dd2a8209c58828a4f51d11261d','a3a63e1e-8c03-4604-85e1-940747a0c664','secrets.set','a8a6da5d116e604f6156ceacf5fe006ec1adc17ce6d388d377f8f4754ba147a6',1798722714417,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('394bbd8a5895def7ac2d1c83f43f61a659c6805784b9f7f34c17eb1d286a82de','10585972-e5bd-4cff-a8b1-7caa6d402a8e','room.create','22c7944aef30b9f259d29659c3906eb6097ab3e8e4a6d7ca66869e211c39fa8b',1798722714432,'confirmed','{"roomId":"704309b9-7794-42ec-a1d7-fd7797226e29","changeId":"7"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('4f1a085c2061b0509e48ea20239ff8515da5bf676b731326c51837e166efc766','13361538-29f1-4b0c-b09e-ce1a292449b8','wire.set','77ad790e832495cf6c378f93de7d6f6ec9a7304f64d8523be49a7b4ba404b7ad',1798722714442,'confirmed','{"wireId":"a6291cbf-073d-47e5-8200-b06072bd0fe7","changeId":"8"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('5a550550f82e3ef22011c18b1e9f1ee9e8884e67d36cca013c1588645d330d54','374746c0-55cb-474c-aac4-536a6c424023','actions.configure','087daf23bc525805dd2a7f545b9851f889f834898f1095bc7607bf6f27f9e682',1798722714471,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('63f5e6ee019662745cb574c1dae8665bc58d6708a754149a14bf1f2a0660d5f1','fff4aa2e-60e8-4be9-9d30-9b1459d1b7e3','deploy.preview_ensure','6b794f6238e69ea40117f78ffb979c159c786291ab5200ad1cd477a7ed2ac2bf',1798722714436,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('66eec220e49d535c4385b927bd1ecea7bf125ee99dac62e37f6f86c02d33f5d2','cbd644b5-ff6f-4a9e-b363-efdeb921cc6e','deploy.ensure_card','0b982d148a1823983ebeb2870570ba6264e2971f6b3b12050ec153abd6221409',1798722822867,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('6cab1517fb100a0203fc709afb87fc5a995ccbc83812f01e37900e9bde1d2726','8da3d9b1-c0f4-498f-8c25-d9b06dca107e','wire.set','914ab40c044e6e6d798081eb9a850bbbb525e631dbea6f0418ba5ae9dda46423',1798722714421,'confirmed','{"wireId":"e0f9dcdd-98da-425d-a0f1-a04ca89d173a","changeId":"6"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('6f773bdcf413b553ded86195c60aedd8db610a3c0e3f56341eb0dde306e8687e','b11e60e8-2cc8-492f-b3ca-ffe86a0747fa','deploy.recipe_save','7b8ccf8c18fc6a2079b37c844354a879366c662e623a24323f76d65cb614090e',1798722714406,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('703335bf3cca1a55f5bf711596317f9bc5b244f79c738581e8e28bf25284902b','f1965939-4f4c-46a2-9c52-bc82876ee317','wire.share','1d3fd40b2a1f78a9e97f1c43d518f34cac66db3319c858c00d6b28ac8eaa00c1',1798722822777,'confirmed','{"wires":[{"wireId":"4df6afac-bc85-4eb8-a061-0ac98cf3331e","memberId":"d6accea7-dbcf-f02e-f2a0-88ee6b84d26d","address":"guest@example.net","created":true,"existing":false,"invitation":"desk is shared with you: https://desk.example.com/\nSign in with guest@example.net."}],"endsAt":null,"timeZone":null,"link":"https://desk.example.com/","changeId":"18"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('818c24cc23f17a89ef7fa445c1234387b1c7528b71062142e74237c8ded11ff5','e5980503-3b4f-4cc2-887b-23de0e268fa3','deploy.ensure_card','eff0c3e02ba97229ff63c380fe76e33e80d10c45f9eb801fac45b8c920121e1e',1798722822842,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('83cfdd5361a24986ee5d22edb894b1e642618ab9a85bfaf789c394805b523642','ff190004-de2c-49b5-8529-79f8bdd0f715','ask.answer','9ed2bbe7c4268516e7b23c419484ae7fcbbe1d3b6e4a94890e6a400672dd8c3b',1798722714353,'confirmed','{}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('99c8b711b7c3a532a9bdd327c2b78f39c85f85138603b4b56b2a759288eec7c1','2c4e8809-c5d4-4a9c-92f3-00813484e1d9','card.create','c979243be6253b6adba28c66bcfaebf2b265d91fac12bb7cd05d5b61057799d2',1798722714482,'confirmed','{"cardId":"542b7624-b5a0-4925-bd78-82be7179d3f0","changeId":"13"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('9d002874ac54c43564e4840680e5f598e7104e5ddcba7316dd4d0290fb4f41ee','0b1d7158-8728-41b1-a4bf-43ca24e136e2','card.create','85c7710a89f354510e34b04d302c851c36788f6bd915395df2e0b0e657a015f2',1798722714464,'confirmed','{"cardId":"e638a850-aba4-4141-8910-14da3cfd5f00","changeId":"10"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('9d2c7a70c8d31b4b99abcffeba21d92479f59a15fecc1b2120e5fb963705fbc2','2c3058eb-f9aa-4ff6-a437-f63c5c09a376','deploy.ensure_card','18bb0692aacee597d40e9ac8290a45e566fbbbf96a76ad24349749d6e6f8cbf8',1798722714358,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('ae5134f8b2a614688a6e9575a49029d53118f585ed5dfdba3da17bf4a01a06a2','06a9cef4-6c39-49a5-b277-b792bbed9064','stores.set_bindings','41783cd054ff61ac4e287208e90caf41569098c84ea1b78f497a8ddbb0adb076',1798722714423,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('b30a1b397ab30e5cbb2efaf8ac39a2bb7afec02a46e5f4fd7b08f65bb1a6496c','66d6abc2-292e-407f-8313-e3d95178eba9','wire.set','261bc1ec6bb953cf548c37e173adecc44ca41b0f42e6c6f2cc641fd746bffe2f',1798722714477,'confirmed','{"wireId":"9a08bcbe-4fcc-4534-bf89-c712fb8eebcf","changeId":"12"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('c84dc9b0507aef4f56b337482c2b6db1a8d8026e702e699424a41eb9a808eafc','4abe8906-a629-42cc-b917-8320676c7f1c','device.invite','673d4ad00206caa7e21eab10d843e77edf966fbfc413d0acbef5a381216854c9',1798722714496,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('c96494bf0c6b6cc6d1e0c7055420552b0e66b9f2b31d56c7e8c4e0b43c02c7f9','b07f02bb-d9b0-42de-86df-856a215615d5','card.delete','7b77d94c7f2beec902f1cbbab2803c75ee7a8be682fa75c9c9b64f18887a4ca5',1798722714490,'confirmed','{"changeId":"15"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('cfe6b543f925538914d1772877407a3736412db8f644d3786d2110e677f332e9','46437b55-a3a6-41d9-8d76-e61cfdd18b81','values.set','ea5fb612e514d647569d218d46c01756affcd4d5a6e6e2c8f4f1eeff5ce76665',1798722714469,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('d5d1cc9694a1bcd579ef4614787c6e86fa38157622a4fe29e1b4985defc397c7','aa377016-b608-4168-b845-8947e8d9c36a','wire.set','8e53f8a1d3e4f635e695e8b3b7aae6b2baef5886c93bb8c2c562b0c24afa82eb',1798722714486,'confirmed','{"wireId":"89b4fc09-200f-42c6-bbc7-d0a9fe52c94c","changeId":"14"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('e4f79a1275588ea7c2ae746a258b5041297bd5cb0adc6c068ebc82774d638ee7','f4aa1ff7-74fc-4abb-a28b-314f8838e4e2','wire.share','1b7a0ca6e33629b8992ec89a2a68aaad6f05851a5d0c630f49582d37b5dd222b',1798722822824,'confirmed','{"wires":[{"wireId":"efc6de06-859f-4a4c-ad32-756bb6ef098f","memberId":"a-4ef78497d823a38d","address":"bob@example.com","created":false,"existing":false,"invitation":"desk is shared with you: https://desk.example.com/\nSign in with bob@example.com."}],"endsAt":null,"timeZone":null,"link":"https://desk.example.com/","changeId":"19"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('e63742ff1c304ef0273c59ea93da950cafeb8bf1c1ced6d42d949c3e5235b488','53c461df-7ac8-4153-ae2c-958aa22aef61','deploy.ensure_card','fa6ea7539c809c5d7f2ea64f1713585232970e29fc677af2306e263838726be2',1798722822762,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('ebcc979814e31156773220b15deb2204631ff6468078211e8660d93c8fdd96c6','70e1fa79-1fce-4ecc-aa80-26708079bef6','card.create','8cfa95498dbffb3632c3e97fb455c1c5ebde7b069a94450547eb6323c70d0188',1798722714411,'confirmed','{"cardId":"3afa440f-414e-48e6-8c5f-d6883fd87bdc","changeId":"5"}');
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('f0d2bd2370ce6e29faf8bac277d16ff39cb670c463c99f2c57b31c0b87ee6196','ad1b8deb-54ea-4920-89dd-f8a23ac2b365','deploy.ensure_card','18bb0692aacee597d40e9ac8290a45e566fbbbf96a76ad24349749d6e6f8cbf8',1798722822838,'committed',NULL);
--
INSERT INTO "command_receipts" ("scope","id","op","binding","accepted_at","outcome","result") VALUES ('f9c77c5e8a93083e1ba33799ebbf34ad50c631e6d9fc1998b6ea6d458d53b600','51dce02b-be29-402a-acbb-fc5906e5e6ce','card.delete','d591ea3d08122dffa24c382cb1a0f2c37bc171445d52f2d87f0be833c1a46aa1',1798722822852,'confirmed','{"changeId":"21"}');
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-api-778-prod','workload',1,'{"name":"api","status":"online","address":"api.example.com","script":"kitshn-app-api-778-prod","hostnames":[],"v2":{"id":"app-api-778-prod","kind":"site.worker","name":"api","addresses":["api.example.com"],"status":"running","group":null,"machine":null},"driver":"cf-worker"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-shop-777-prod','workload',1,'{"name":"shop","status":"online","address":"shop.example.com","project":"app-shop-777-prod","v2":{"id":"app-shop-777-prod","kind":"site.compose","name":"shop","addresses":["shop.example.com"],"status":"running","group":null,"machine":"m1"},"driver":"compose"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('blog','external:kitshn2',1,'{"name":"blog","status":"online","address":"blog.example.com","v2":{"id":"blog","kind":"site.static","name":"blog","addresses":["blog.example.com"],"status":"running","group":null,"machine":null},"type":"site.static"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('kitshn-admin','external:kitshn2',1,'{"name":"kitshn admin","status":"online","address":"kit.example.com","v2":{"id":"kitshn-admin","kind":"kitshn.admin","name":"kitshn admin","addresses":["kit.example.com"],"status":"running","group":null,"machine":null},"type":"kitshn.admin"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('m1','place',2,'{"status":"online","v2":{"id":"m1","kind":"machine","name":"box","addresses":[],"status":"running","group":null,"machine":"m1"},"machine":{"id":"m1","name":"box","order":0,"serviceTokenId":"st-m1","clientId":"cid-m1","tunnelId":"tun-m1"},"kind":"machine"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('place-edge','place',1,'{"kind":"edge","ingress":"tunnel"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-web-779-prod','workload',1,'{"driver":"cf-worker","status":"online","appKey":"app","hostnames":["web.example.com"],"address":"web.example.com","repoId":"779","script":"kitshn-app-web-779-prod","envBindings":{}}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('3afa440f-414e-48e6-8c5f-d6883fd87bdc','values_meta',1,'{"keys":{}}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-web-779-pr-4','workload',1,'{"hostnames":["web-pr-4.example.com"],"address":"web-pr-4.example.com","driver":"cf-worker","status":"online","script":"kitshn-app-web-779-pr-4"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('e638a850-aba4-4141-8910-14da3cfd5f00','values_meta',1,'{"keys":{}}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('e638a850-aba4-4141-8910-14da3cfd5f00','actions',1,'{"hello":{"kind":"http","title":"Say hello","level":"use","url":"https://api.example.net/hello","method":"POST","schedule":"7 5 * * *","grantedBy":"a-a6a7bece6f7fe06c"}}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('screen-4a556e817e1e','screen',1,'{"tiles":"map","start":true}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-desk-ab9495e5c5bda8cf','workload',1,'{"driver":"cf-worker","status":"online","appKey":"app","hostnames":["desk.example.com"],"address":"desk.example.com","claim":"github:acme/desk","script":"kitshn-app-desk-ab9495e5c5bda8cf"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-notes-550ecbcbb13f1827','workload',1,'{"driver":"cf-worker","status":"online","appKey":"app","hostnames":["notes.example.com"],"address":"notes.example.com","claim":"folder:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","script":"kitshn-app-notes-550ecbcbb13f1827"}',NULL);
--
INSERT INTO "card_capabilities" ("card_id","capability","version","config","granted_by") VALUES ('app-desk-135f920d9db21de0','workload',1,'{"driver":"cf-worker","status":"online","appKey":"late","hostnames":["late.example.com"],"address":"late.example.com","claim":"github:acme/desk","script":"kitshn-app-desk-135f920d9db21de0"}',NULL);
--
INSERT INTO "member_generations" ("member","generation") VALUES ('a-4ef78497d823a38d','B012CF24FE46C2D9A5E5FE168775B1EC');
--
INSERT INTO "member_generations" ("member","generation") VALUES ('a-a6a7bece6f7fe06c','1F860A6CFA3B019EDE75AD6C19292CA4');
--
INSERT INTO "member_generations" ("member","generation") VALUES ('d6accea7-dbcf-f02e-f2a0-88ee6b84d26d','5A083FF067804C972E164F3A9F5570F7');
--
INSERT INTO "trust_settings" ("id","revision","default_age_ms","providers") VALUES (1,'93D090E9D04CB6DA8B746903E8F46A71',600000,'[]');
--
CREATE INDEX jobs_state ON "v2_jobs" (state, expires_at);
--
CREATE INDEX deploys_resource ON deploys (resource_id);
--
CREATE INDEX deploys_badge ON deploys (lower(repo), app_key, environment);
--
CREATE INDEX library_addresses_item ON library_addresses (item_id);
--
CREATE UNIQUE INDEX notifications_open ON notifications (source, key) WHERE closed_at IS NULL;
--
CREATE INDEX backups_card ON backups (card, at);
--
CREATE INDEX proposals_state ON proposals (state, expires_at);
--
CREATE INDEX proposals_machine ON proposals (machine_id, state);
--
CREATE INDEX ask_events_machine ON ask_events (machine_id, id);
--
CREATE INDEX ask_labels_search ON ask_labels (key, value, event_id);
--
CREATE INDEX ask_labels_event ON ask_labels (event_id);
--
CREATE INDEX notify_tokens_card ON notify_tokens (card_id, created_at);
--
CREATE INDEX proposals_credential ON proposals (credential, state);
--
CREATE INDEX deploy_instances_job ON deploy_instances (job_id);
--
CREATE INDEX forward_nonces_at ON forward_nonces (at);
--
CREATE INDEX notifications_state ON notifications (state);
--
CREATE INDEX library_previous ON library (previous_size) WHERE previous_size IS NOT NULL;
--
CREATE INDEX library_added ON library (kind) WHERE added_by IS NOT NULL;
--
CREATE INDEX repos_first_seen ON repos (first_seen);
--
CREATE INDEX deploys_compose_live ON deploys (expires_at) WHERE kind = 'deploy' AND app = 'compose';
--
CREATE INDEX tunnel_objects_retry ON tunnel_objects (retry_at) WHERE error IS NOT NULL;
--
CREATE INDEX dns_objects_retry ON dns_objects (retry_at) WHERE error IS NOT NULL;
--
CREATE INDEX route_objects_retry ON route_objects (retry_at) WHERE error IS NOT NULL;
--
CREATE INDEX wires_ends_at ON wires (ends_at) WHERE ends_at IS NOT NULL;
--
CREATE INDEX wires_target ON wires (target_kind, target_id);
--
CREATE INDEX wires_who ON wires (who);
--
CREATE INDEX cards_room ON cards (room_id);
--
CREATE INDEX rooms_parent ON rooms (parent_room_id);
--
CREATE INDEX member_edges_member ON member_edges (member_id);
--
CREATE INDEX changes_at ON changes (at);
--
CREATE INDEX asks_state_expires ON asks (state, expires_at);
--
CREATE UNIQUE INDEX asks_pending_dedupe ON asks (caller, target, shape, args_hash) WHERE state = 'pending';
--
CREATE INDEX passes_expires ON passes (expires_at);
--
CREATE INDEX jobs_place_state ON jobs (place_id, state);
--
CREATE INDEX jobs_created_at ON jobs (created_at);
--
CREATE INDEX offline_drops_place ON offline_drops (place_id, state);
--
CREATE INDEX offline_drops_expires ON offline_drops (expires_at);
--
CREATE INDEX card_links_to ON card_links (to_card_id);
--
CREATE INDEX capability_sync_retry ON capability_sync (retry_at) WHERE retry_at IS NOT NULL;
--
CREATE INDEX action_schedules_next ON action_schedules (next_run_at);
--
CREATE INDEX action_schedules_trigger ON action_schedules (trigger) WHERE trigger IS NOT NULL;
--
CREATE INDEX deliveries_next ON deliveries (next_at) WHERE state = 'pending';
--
CREATE INDEX deliveries_lease ON deliveries (lease_until) WHERE state = 'leased';
--
CREATE INDEX site_visible ON site_releases(card_id,revision DESC) WHERE current=1 OR state IN ('staging','activating');
--
CREATE UNIQUE INDEX site_current ON site_releases(card_id) WHERE current=1;
--
CREATE INDEX live_session_jobs ON jobs (place_id,id) WHERE state IN ('queued','running') AND place_id IS NOT NULL AND json_type(progress, '$.sessions')='array';
--
CREATE INDEX receipt_age ON command_receipts (accepted_at);
--
CREATE INDEX capability_pending ON capability_sync (card_id, capability) WHERE desired_version IS NULL OR applied_version IS NULL OR applied_version != desired_version;
--
CREATE INDEX changes_undoes ON changes (undoes) WHERE undoes IS NOT NULL;
--
CREATE INDEX jobs_failed ON jobs (created_at DESC, id DESC) WHERE state = 'failed' OR state = 'lost';
--
CREATE INDEX deliveries_retention ON deliveries (updated_at) WHERE state NOT IN ('pending', 'leased');
--
CREATE INDEX card_icons_card ON card_icons (card_id);
--
CREATE INDEX clients_state ON client_connections(state,expires_at);
--
CREATE INDEX clients_initiator ON client_connections(initiator,entry,state);
--
CREATE INDEX pending_drops ON site_drops(caller,created DESC) WHERE draft IS NOT NULL;
--
CREATE INDEX deliveries_queue ON deliveries (subscription_id, state, target, place_id, next_at, created_at);
--
CREATE INDEX deliveries_concurrency ON deliveries (subscription_id, concurrency_key) WHERE state IN ('pending', 'leased') AND concurrency_key != '';
--
CREATE INDEX deliveries_debounce ON deliveries (subscription_id, debounce_key) WHERE state = 'pending' AND attempt = 0 AND debounce_key IS NOT NULL;
--
CREATE INDEX deliveries_throttle ON deliveries (subscription_id, throttle_key, subscription_version, created_at) WHERE state != 'dropped' AND throttle_key IS NOT NULL;
--
CREATE INDEX deliveries_start_by ON deliveries (start_by) WHERE state = 'pending' AND start_by IS NOT NULL;
--
CREATE INDEX page_alarm ON public_pages(due) WHERE due IS NOT NULL;
--
CREATE INDEX cf_retry ON cf_objects(retry_at) WHERE retry_at IS NOT NULL;
--
CREATE INDEX cf_access_host ON cf_objects(CASE WHEN instr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),':')>1 THEN lower(substr(substr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),instr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),':')+1),1,instr(substr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),instr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),':')+1)||'/','/')-1)) END) WHERE kind IN ('access_app','cf-access') AND json_type(applied,'$.aud')='text' AND json_extract(applied,'$.aud')!='';
--
CREATE INDEX jobs_card_created ON jobs(card_id,created_at DESC);
--
CREATE INDEX jobs_backup ON jobs(card_id,created_at DESC,id) WHERE kind='backup' AND state='succeeded' AND card_id IS NOT NULL;
--
CREATE INDEX jobs_active ON jobs(created_at DESC,id DESC) WHERE state IN ('queued', 'running');
--
CREATE INDEX jobs_placement ON jobs(card_id,COALESCE(ended_at,created_at)) WHERE (kind IN ('deploy','rollback','teardown') OR (kind='session' AND summary='service.publish'))
    AND summary IS NOT 'site.deploy_bundle' AND card_id IS NOT NULL AND state IN ('running','queued','succeeded');
--
CREATE INDEX changes_answers ON changes(summary) WHERE summary GLOB 'ask.answer *';
--
CREATE INDEX passes_job ON passes(job_id);
--
CREATE INDEX asks_page ON asks(json_extract(spec,'$.publish.cardId')) WHERE json_extract(spec,'$.publish.cardId') IS NOT NULL;
--
CREATE INDEX site_card ON site_releases(card_id);
--
CREATE INDEX asks_release ON asks(json_extract(spec,'$.releaseRequest')) WHERE json_extract(spec,'$.releaseRequest') IS NOT NULL;
--
CREATE INDEX asks_app ON asks(json_extract(spec,'$.app'),created_at) WHERE json_extract(spec,'$.app') IS NOT NULL;
--
CREATE INDEX asks_run ON asks(json_extract(spec,'$.repoRun.runId')) WHERE json_extract(spec,'$.repoRun.runId') IS NOT NULL;
--
CREATE INDEX run_restarts_due ON run_restarts(due) WHERE due IS NOT NULL;
--
CREATE INDEX deliveries_newest ON deliveries (subscription_id, created_at DESC, id) WHERE created_at > 0;
--
CREATE INDEX deliveries_stopping ON deliveries (next_at) WHERE state NOT IN ('pending', 'leased') AND next_at IS NOT NULL;
--
CREATE INDEX commit_checks_due ON commit_checks (due) WHERE due IS NOT NULL;
--
CREATE INDEX oauth_auth_req_initiator ON oauth_auth_requests (initiator_id, status, expires_at);
--
CREATE UNIQUE INDEX oauth_auth_req_code ON oauth_auth_requests (code_hash) WHERE code_hash IS NOT NULL;
--
CREATE INDEX oauth_connections_state ON oauth_connections (state, expires_at);
--
CREATE INDEX oauth_connections_grantor ON oauth_connections (granted_by, state);
--
CREATE INDEX card_capabilities_capability ON card_capabilities (capability);
--
CREATE INDEX changes_members ON changes(member) WHERE patch GLOB '*"table":"members"*';
--
CREATE INDEX cards_place ON cards(place_id) WHERE place_id IS NOT NULL;
--
CREATE INDEX asks_created ON asks(created_at DESC,id DESC) WHERE created_at > 0;
--
CREATE INDEX asks_unapproved ON asks(created_at DESC,id DESC) WHERE state IN ('pending', 'denied', 'expired');
--
CREATE INDEX asks_approved_call ON asks(caller,shape,args_hash) WHERE state='approved';
--
CREATE INDEX site_goes ON plugin_kv(coalesce(json_extract(CASE WHEN json_valid(CAST(blob AS TEXT)) THEN CAST(blob AS TEXT) END,'$.retryAt'),json_extract(CASE WHEN json_valid(CAST(blob AS TEXT)) THEN CAST(blob AS TEXT) END,'$.deletedAt')+604800000)) WHERE plugin_kind='deleted-sites';
--
CREATE INDEX site_page_request ON site_releases(CASE WHEN json_valid(plan) THEN json_extract(plan,'$.combinedId') END) WHERE current=1 AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.page') END AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.combinedId') END IS NOT NULL;
--
CREATE INDEX site_move_request ON site_releases(CASE WHEN json_valid(plan) THEN json_extract(plan,'$.combinedId') END) WHERE state IN ('routing','cleanup') AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.retire') END IS NOT NULL AND CASE WHEN json_valid(plan) THEN json_extract(plan,'$.combinedId') END IS NOT NULL;
--
CREATE INDEX asks_waiting ON asks(expires_at) WHERE state='approved' AND (json_extract(spec,'$.usedAt') IS NULL OR json_extract(spec,'$.publish') IS NOT NULL);
--
CREATE INDEX asks_versions ON asks(json_extract(spec,'$.answer.until')) WHERE json_extract(spec,'$.answer.until') IS NOT NULL;
--
CREATE UNIQUE INDEX current_login ON auth_sessions(handle_hash) WHERE active=1;
--
CREATE INDEX reusable_evidence ON verification_proofs(session,scope,expires) WHERE reusable=1;
--
CREATE INDEX auth_sessions_expiry ON auth_sessions(expires);
--
CREATE INDEX auth_signouts_expiry ON auth_signouts(expires);
--
CREATE INDEX verification_challenges_expiry ON verification_challenges(expires);
--
CREATE INDEX verification_proofs_expiry ON verification_proofs(expires);
--
CREATE INDEX request_due ON request_parents(expires_at) WHERE closed IS NULL;
--
CREATE INDEX request_caller ON request_parents(caller) WHERE closed IS NULL;
--
CREATE UNIQUE INDEX request_pending ON request_parents(caller,
    json_extract(frozen,'$.op'),json_extract(frozen,'$.origin')) WHERE closed IS NULL;
--
CREATE INDEX request_retention ON request_parents(closed_at) WHERE closed_at IS NOT NULL;
--
CREATE UNIQUE INDEX request_approvals ON request_answers(parent,principal)
    WHERE json_extract(decision,'$.action')='approve';
--
CREATE INDEX request_history_failed ON request_history(audience,expires_at,id) WHERE failed=1;
--
CREATE INDEX past_request_retention ON past_requests(closed_at);
--
CREATE INDEX request_prompt_due ON request_prompts(due) WHERE due IS NOT NULL;
--
CREATE INDEX request_standing ON request_operation_refs(parent) WHERE json_type(projection,'$.stands')='array';
--
CREATE INDEX sharing_expiry ON sharing_receipts(expires);
--
CREATE INDEX signed_check_expiry ON signed_check_receipts(replay_until);
--
CREATE TRIGGER deploy_cards_insert AFTER INSERT ON deploys WHEN NEW.kind = 'deploy' BEGIN
      INSERT INTO deploy_cards (resource_id, newest_id, newest_state, newest_reason, deployed, preview, repo_ids)
      VALUES (NEW.resource_id, NEW.id, NEW.state, NEW.reason, NEW.repo_id IS NOT NULL OR NEW.state = 'done',
        CASE WHEN (NEW.repo_id IS NOT NULL OR NEW.state = 'done') AND NEW.environment GLOB 'pr-[0-9]*'
          THEN NEW.environment END,
        CASE WHEN NEW.repo_id IS NULL THEN '[]' ELSE json_array(NEW.repo_id) END)
      ON CONFLICT (resource_id) DO UPDATE SET newest_id = NEW.id, newest_state = NEW.state, newest_reason = NEW.reason,
        deployed = deployed OR excluded.deployed, preview = COALESCE(excluded.preview, preview),
        repo_ids = CASE WHEN NEW.repo_id IS NULL OR NEW.repo_id IN (SELECT value FROM json_each(repo_ids))
          THEN repo_ids ELSE json_insert(repo_ids, '$[#]', NEW.repo_id) END;
    END;
--
CREATE TRIGGER deploy_cards_update AFTER UPDATE OF state, reason, repo_id ON deploys WHEN NEW.kind = 'deploy' BEGIN
      UPDATE deploy_cards SET
        newest_state = CASE WHEN newest_id = NEW.id THEN NEW.state ELSE newest_state END,
        newest_reason = CASE WHEN newest_id = NEW.id THEN NEW.reason ELSE newest_reason END,
        deployed = deployed OR NEW.repo_id IS NOT NULL OR NEW.state = 'done',
        preview = CASE WHEN (NEW.repo_id IS NOT NULL OR NEW.state = 'done') AND NEW.environment GLOB 'pr-[0-9]*'
          THEN NEW.environment ELSE preview END,
        repo_ids = CASE WHEN NEW.repo_id IS NULL OR NEW.repo_id IN (SELECT value FROM json_each(repo_ids))
          THEN repo_ids ELSE json_insert(repo_ids, '$[#]', NEW.repo_id) END
      WHERE resource_id = NEW.resource_id;
    END;
--
CREATE TRIGGER rooms_depth_insert BEFORE INSERT ON rooms
   WHEN NEW.parent_room_id IS NOT NULL
     AND (SELECT parent_room_id FROM rooms WHERE id = NEW.parent_room_id) IS NOT NULL
   BEGIN SELECT RAISE(ABORT, 'room depth: the parent is a folder'); END;
--
CREATE TRIGGER rooms_depth_update BEFORE UPDATE OF parent_room_id ON rooms
   WHEN NEW.parent_room_id IS NOT NULL
   BEGIN
     SELECT RAISE(ABORT, 'room depth: the parent is a folder')
       WHERE (SELECT parent_room_id FROM rooms WHERE id = NEW.parent_room_id) IS NOT NULL;
     SELECT RAISE(ABORT, 'room depth: the room has folders')
       WHERE EXISTS (SELECT 1 FROM rooms WHERE parent_room_id = NEW.id);
   END;
--
CREATE TRIGGER rooms_private_delete BEFORE DELETE ON rooms WHEN OLD.id = 'private'
   BEGIN SELECT RAISE(ABORT, 'the private room stays'); END;
--
CREATE TRIGGER wires_target_insert BEFORE INSERT ON wires WHEN NOT (CASE NEW.target_kind
  WHEN 'room' THEN EXISTS (SELECT 1 FROM rooms WHERE id = NEW.target_id)
  ELSE EXISTS (SELECT 1 FROM cards WHERE id = NEW.target_id) END)
   BEGIN SELECT RAISE(ABORT, 'wire target does not exist'); END;
--
CREATE TRIGGER wires_target_update BEFORE UPDATE OF target_kind, target_id ON wires
   WHEN NOT (CASE NEW.target_kind
  WHEN 'room' THEN EXISTS (SELECT 1 FROM rooms WHERE id = NEW.target_id)
  ELSE EXISTS (SELECT 1 FROM cards WHERE id = NEW.target_id) END)
   BEGIN SELECT RAISE(ABORT, 'wire target does not exist'); END;
--
CREATE TRIGGER wires_private_insert BEFORE INSERT ON wires
   WHEN NEW.target_kind = 'room' AND NEW.target_id = 'private'
   BEGIN SELECT RAISE(ABORT, 'the private room has no wires'); END;
--
CREATE TRIGGER wires_private_update BEFORE UPDATE OF target_kind, target_id ON wires
   WHEN NEW.target_kind = 'room' AND NEW.target_id = 'private'
   BEGIN SELECT RAISE(ABORT, 'the private room has no wires'); END;
--
CREATE TRIGGER rooms_wires_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM wires WHERE target_kind = 'room' AND target_id = OLD.id; END;
--
CREATE TRIGGER cards_wires_delete AFTER DELETE ON cards
   BEGIN DELETE FROM wires WHERE target_kind = 'card' AND target_id = OLD.id; END;
--
CREATE TRIGGER member_edges_set_insert BEFORE INSERT ON member_edges
   WHEN (SELECT kind FROM members WHERE id = NEW.set_id) != 'set'
   BEGIN SELECT RAISE(ABORT, 'member edge: the parent is not a set'); END;
--
CREATE TRIGGER member_edges_cycle_insert BEFORE INSERT ON member_edges
   WHEN EXISTS (WITH RECURSIVE reached (id) AS (
    SELECT NEW.member_id UNION SELECT e.member_id FROM member_edges e JOIN reached r ON e.set_id = r.id
  ) SELECT 1 FROM reached WHERE id = NEW.set_id)
   BEGIN SELECT RAISE(ABORT, 'member edge: cycle'); END;
--
CREATE TRIGGER member_edges_no_update BEFORE UPDATE ON member_edges
   BEGIN SELECT RAISE(ABORT, 'member edge: delete and insert instead'); END;
--
CREATE TRIGGER members_kind_update BEFORE UPDATE OF kind ON members WHEN NEW.kind != OLD.kind
   BEGIN SELECT RAISE(ABORT, 'member kind does not change'); END;
--
CREATE TRIGGER rooms_top_delete BEFORE DELETE ON rooms WHEN OLD.id = 'kitshn'
     BEGIN SELECT RAISE(ABORT, 'the kitshn room stays'); END;
--
CREATE TRIGGER members_everyone_delete BEFORE DELETE ON members WHEN OLD.id = 'everyone'
   BEGIN SELECT RAISE(ABORT, 'the everyone member stays'); END;
--
CREATE TRIGGER members_everyone_update BEFORE UPDATE ON members WHEN OLD.id = 'everyone'
   BEGIN SELECT RAISE(ABORT, 'the everyone member does not change'); END;
--
CREATE TRIGGER members_everyone_verifier BEFORE INSERT ON members
   WHEN NEW.verifier = 'everyone' AND NEW.id != 'everyone'
   BEGIN SELECT RAISE(ABORT, 'only the everyone member has the everyone verifier'); END;
--
CREATE TRIGGER members_everyone_verifier_update BEFORE UPDATE OF verifier ON members
   WHEN NEW.verifier = 'everyone' AND NEW.id != 'everyone'
   BEGIN SELECT RAISE(ABORT, 'only the everyone member has the everyone verifier'); END;
--
CREATE TRIGGER members_identity_update BEFORE UPDATE OF identity ON members WHEN NEW.identity != OLD.identity
     BEGIN SELECT RAISE(ABORT, 'member kind does not change'); END;
--
CREATE TRIGGER member_edges_identity_leaf BEFORE INSERT ON member_edges
     WHEN (SELECT identity FROM members WHERE id = NEW.set_id) = 1
       AND (NEW.member_id = 'everyone' OR (SELECT kind FROM members WHERE id = NEW.member_id) != 'leaf')
     BEGIN SELECT RAISE(ABORT, 'member edge: an identity holds only leaves'); END;
--
CREATE TRIGGER member_edges_one_identity BEFORE INSERT ON member_edges
     WHEN (SELECT identity FROM members WHERE id = NEW.set_id) = 1 AND EXISTS (
       SELECT 1 FROM member_edges e JOIN members m ON m.id = e.set_id WHERE e.member_id = NEW.member_id AND m.identity = 1)
     BEGIN SELECT RAISE(ABORT, 'member edge: the leaf sits in another identity'); END;
--
CREATE TRIGGER cards_place_edge_delete BEFORE DELETE ON cards WHEN OLD.id = 'place-edge'
   BEGIN SELECT RAISE(ABORT, 'the place-edge card stays'); END;
--
CREATE TRIGGER members_managed_update BEFORE UPDATE OF managed_by ON members
   WHEN NEW.managed_by IS NOT OLD.managed_by
   BEGIN SELECT RAISE(ABORT, 'an automated set keeps its owner'); END;
--
CREATE TRIGGER members_managed_delete BEFORE DELETE ON members WHEN OLD.managed_by IS NOT NULL
   BEGIN SELECT RAISE(ABORT, 'an automated set stays'); END;
--
CREATE TRIGGER members_deploy_set_delete BEFORE DELETE ON members WHEN OLD.id = 'label:deploy'
   BEGIN SELECT RAISE(ABORT, 'the set Deploy machines stays'); END;
--
CREATE TRIGGER cards_subscriptions_delete AFTER DELETE ON cards
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'card' AND subject_id = OLD.id; END;
--
CREATE TRIGGER rooms_subscriptions_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'room' AND subject_id = OLD.id; END;
--
CREATE TRIGGER members_no_oauth_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'oauth' OR NEW.verifier = 'oauth')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN SELECT RAISE(ABORT, 'OAuth Members cannot change identity'); END;
--
CREATE TRIGGER member_edges_no_guest BEFORE INSERT ON member_edges
   WHEN EXISTS (SELECT 1 FROM members m WHERE m.id = NEW.member_id AND (json_extract(m.body, '$.guest') IS 1))
   BEGIN SELECT RAISE(ABORT, 'a guest joins no set or identity'); END;
--
CREATE TRIGGER members_guest_is_person BEFORE INSERT ON members
   WHEN (json_extract(NEW.body, '$.guest') IS 1) AND NEW.verifier IS NOT 'person'
   BEGIN SELECT RAISE(ABORT, 'only a person is a guest'); END;
--
CREATE TRIGGER missing_app_delete AFTER DELETE ON cards
      BEGIN DELETE FROM plugin_kv WHERE plugin_kind='missing-app' AND scope_key=OLD.id; END;
--
CREATE TRIGGER public_pages_site_heads_INSERT AFTER INSERT ON site_heads
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
--
CREATE TRIGGER public_pages_site_heads_UPDATE AFTER UPDATE ON site_heads
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
--
CREATE TRIGGER public_pages_site_heads_DELETE AFTER DELETE ON site_heads
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
--
CREATE TRIGGER public_pages_site_file_publications_INSERT AFTER INSERT ON site_file_publications
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
--
CREATE TRIGGER public_pages_site_file_publications_UPDATE AFTER UPDATE ON site_file_publications
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
--
CREATE TRIGGER public_pages_site_file_publications_DELETE AFTER DELETE ON site_file_publications
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
--
CREATE TRIGGER policy_cf_objects_INSERT AFTER INSERT ON cf_objects
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_cf_objects_UPDATE AFTER UPDATE ON cf_objects
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_cf_objects_DELETE AFTER DELETE ON cf_objects
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_client_connections_INSERT AFTER INSERT ON client_connections
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_client_connections_UPDATE AFTER UPDATE ON client_connections
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_client_connections_DELETE AFTER DELETE ON client_connections
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_event_subscriptions_INSERT AFTER INSERT ON event_subscriptions
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_event_subscriptions_UPDATE AFTER UPDATE ON event_subscriptions
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_event_subscriptions_DELETE AFTER DELETE ON event_subscriptions
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_capability_sync_INSERT AFTER INSERT ON capability_sync
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_capability_sync_UPDATE AFTER UPDATE ON capability_sync
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_capability_sync_DELETE AFTER DELETE ON capability_sync
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_plugin_kv_INSERT AFTER INSERT ON plugin_kv
        WHEN (NEW.plugin_kind='daemon-exposures') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_plugin_kv_UPDATE AFTER UPDATE ON plugin_kv
        WHEN (OLD.plugin_kind='daemon-exposures') OR (NEW.plugin_kind='daemon-exposures') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_plugin_kv_DELETE AFTER DELETE ON plugin_kv
        WHEN (OLD.plugin_kind='daemon-exposures') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_jobs_INSERT AFTER INSERT ON jobs
        WHEN (NEW.state IN ('queued','running') AND NEW.place_id IS NOT NULL AND json_type(NEW.progress,'$.sessions')='array') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_jobs_UPDATE AFTER UPDATE ON jobs
        WHEN (OLD.state IN ('queued','running') AND OLD.place_id IS NOT NULL AND json_type(OLD.progress,'$.sessions')='array') OR (NEW.state IN ('queued','running') AND NEW.place_id IS NOT NULL AND json_type(NEW.progress,'$.sessions')='array') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_jobs_DELETE AFTER DELETE ON jobs
        WHEN (OLD.state IN ('queued','running') AND OLD.place_id IS NOT NULL AND json_type(OLD.progress,'$.sessions')='array') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
--
CREATE TRIGGER policy_meta_INSERT AFTER INSERT ON meta WHEN (NEW.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR NEW.key GLOB 'site-hook-client:*') OR (NEW.key='graph_revision' OR NEW.key IN ('v3_schema_version','v3_additions')
      OR (NEW.key='pause_mode' AND (NEW.value='lockdown')) OR (NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0))
        BEGIN
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch' AND (NEW.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR NEW.key GLOB 'site-hook-client:*');
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision' AND NEW.key IN ('v3_schema_version','v3_additions');
          INSERT INTO meta(key,value) SELECT 'pages_dirty','1'
            WHERE (NEW.key='graph_revision' OR NEW.key IN ('v3_schema_version','v3_additions')
      OR (NEW.key='pause_mode' AND (NEW.value='lockdown')) OR (NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0)) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty');
        END;
--
CREATE TRIGGER policy_meta_UPDATE AFTER UPDATE ON meta WHEN (OLD.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR OLD.key GLOB 'site-hook-client:*' OR NEW.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR NEW.key GLOB 'site-hook-client:*') OR (NEW.key='graph_revision' OR NEW.key IN ('v3_schema_version','v3_additions')
      OR (NEW.key='pause_mode' AND (OLD.value='lockdown' OR NEW.value='lockdown')) OR (NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0))
        BEGIN
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch' AND (OLD.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR OLD.key GLOB 'site-hook-client:*' OR NEW.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR NEW.key GLOB 'site-hook-client:*');
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision' AND NEW.key IN ('v3_schema_version','v3_additions');
          INSERT INTO meta(key,value) SELECT 'pages_dirty','1'
            WHERE (NEW.key='graph_revision' OR NEW.key IN ('v3_schema_version','v3_additions')
      OR (NEW.key='pause_mode' AND (OLD.value='lockdown' OR NEW.value='lockdown')) OR (NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0)) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty');
        END;
--
CREATE TRIGGER policy_meta_DELETE AFTER DELETE ON meta WHEN (OLD.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR OLD.key GLOB 'site-hook-client:*') OR (OLD.key='graph_revision' OR OLD.key IN ('v3_schema_version','v3_additions')
      OR (OLD.key='pause_mode' AND (OLD.value='lockdown')))
        BEGIN
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch' AND (OLD.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR OLD.key GLOB 'site-hook-client:*');
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision' AND OLD.key IN ('v3_schema_version','v3_additions');
          INSERT INTO meta(key,value) SELECT 'pages_dirty','1'
            WHERE (OLD.key='graph_revision' OR OLD.key IN ('v3_schema_version','v3_additions')
      OR (OLD.key='pause_mode' AND (OLD.value='lockdown'))) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty');
        END;
--
CREATE TRIGGER deliveries_job_delete AFTER DELETE ON deliveries WHEN OLD.attempt > 0
    BEGIN UPDATE jobs SET state = 'canceled', ended_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
      WHERE id = OLD.id || '_' || OLD.attempt AND state = 'running'; END;
--
CREATE TRIGGER commit_checks_change AFTER UPDATE OF state, target ON deliveries
    WHEN OLD.state != NEW.state OR OLD.target != NEW.target
    BEGIN UPDATE commit_checks SET due = 0 WHERE run = NEW.id; END;
--
CREATE TRIGGER commit_checks_delete AFTER DELETE ON deliveries
    BEGIN UPDATE commit_checks SET due = 0 WHERE run = OLD.id; END;
--
CREATE TRIGGER member_edges_no_oauth_account BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'oauth'
      AND (SELECT identity FROM members WHERE id = NEW.set_id) = 1
    BEGIN SELECT RAISE(ABORT, 'OAuth Members cannot join an account'); END;
--
CREATE TRIGGER members_oauth_delete BEFORE DELETE ON members WHEN OLD.verifier = 'oauth'
    BEGIN
      UPDATE oauth_connections SET state = 'revoked', refresh_hash = NULL, ended_reason = 'disconnected',
          ended_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE member_id = OLD.id AND state = 'connected';
    END;
--
CREATE TRIGGER oauth_connection_ends AFTER UPDATE OF state ON oauth_connections
    WHEN OLD.state = 'connected' AND NEW.state != 'connected' AND NEW.ended_reason IS NOT 'signed in again'
      AND NEW.member_id IS NOT NULL
    BEGIN UPDATE asks SET state = 'expired' WHERE caller = NEW.member_id AND state = 'pending'; END;
--
CREATE TRIGGER oauth_connection_goes AFTER DELETE ON oauth_connections
    WHEN OLD.state = 'connected' AND OLD.member_id IS NOT NULL
    BEGIN UPDATE asks SET state = 'expired' WHERE caller = OLD.member_id AND state = 'pending'; END;
--
CREATE TRIGGER member_edges_no_view BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'view'
    BEGIN SELECT RAISE(ABORT, 'a view joins no set or identity'); END;
--
CREATE TRIGGER members_no_view_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'view' OR NEW.verifier = 'view')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN SELECT RAISE(ABORT, 'a view cannot change identity'); END;
--
CREATE TRIGGER members_kernel_sets_insert AFTER INSERT ON members WHEN NEW.kind = 'leaf'
   BEGIN INSERT INTO member_edges (set_id, member_id) SELECT 'all:people', NEW.id
     WHERE NEW.verifier = 'person' AND NOT (json_extract(NEW.body, '$.guest') IS 1) AND EXISTS (SELECT 1 FROM members WHERE id = 'all:people');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:machines', NEW.id
     WHERE NEW.verifier = 'place' AND instr(NEW.external_id, '/') = 0 AND EXISTS (SELECT 1 FROM members WHERE id = 'all:machines');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:repos', NEW.id
     WHERE NEW.verifier = 'repo' AND EXISTS (SELECT 1 FROM members WHERE id = 'all:repos');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:members', NEW.id
     WHERE (NEW.verifier IN ('person', 'token', 'place', 'repo') AND NOT (json_extract(NEW.body, '$.guest') IS 1)) AND EXISTS (SELECT 1 FROM members WHERE id = 'all:members'); END;
--
CREATE TRIGGER members_kernel_sets_update AFTER UPDATE OF verifier, external_id, body ON members
   WHEN NEW.kind = 'leaf' AND (NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id
     OR (json_extract(NEW.body, '$.guest') IS 1) IS NOT (json_extract(OLD.body, '$.guest') IS 1))
   BEGIN
     DELETE FROM member_edges WHERE member_id = NEW.id AND set_id IN ('all:people', 'all:machines', 'all:repos', 'all:members');
     INSERT INTO member_edges (set_id, member_id) SELECT 'all:people', NEW.id
     WHERE NEW.verifier = 'person' AND NOT (json_extract(NEW.body, '$.guest') IS 1) AND EXISTS (SELECT 1 FROM members WHERE id = 'all:people');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:machines', NEW.id
     WHERE NEW.verifier = 'place' AND instr(NEW.external_id, '/') = 0 AND EXISTS (SELECT 1 FROM members WHERE id = 'all:machines');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:repos', NEW.id
     WHERE NEW.verifier = 'repo' AND EXISTS (SELECT 1 FROM members WHERE id = 'all:repos');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:members', NEW.id
     WHERE (NEW.verifier IN ('person', 'token', 'place', 'repo') AND NOT (json_extract(NEW.body, '$.guest') IS 1)) AND EXISTS (SELECT 1 FROM members WHERE id = 'all:members');
   END;
--
CREATE TRIGGER members_guest_leaves_sets BEFORE UPDATE OF body ON members
   WHEN (json_extract(NEW.body, '$.guest') IS 1) AND NOT (json_extract(OLD.body, '$.guest') IS 1)
     AND EXISTS (SELECT 1 FROM member_edges e WHERE e.member_id = NEW.id AND e.set_id NOT IN ('all:people', 'all:machines', 'all:repos', 'all:members'))
   BEGIN SELECT RAISE(ABORT, 'a guest joins no set or identity'); END;
--
CREATE TRIGGER card_capabilities_place_edge_delete BEFORE DELETE ON card_capabilities
   WHEN OLD.card_id = 'place-edge' AND OLD.capability = 'place'
   BEGIN SELECT RAISE(ABORT, 'the place-edge card stays a place'); END;
--
CREATE TRIGGER card_capabilities_place_edge_kind BEFORE UPDATE OF config ON card_capabilities
   WHEN NEW.capability = 'place' AND (NEW.card_id = 'place-edge') != (json_extract(NEW.config, '$.kind') IS 'edge')
   BEGIN SELECT RAISE(ABORT, 'only place-edge is a place of kind edge'); END;
--
CREATE TRIGGER card_capabilities_place_edge_kind_insert BEFORE INSERT ON card_capabilities
   WHEN NEW.capability = 'place' AND (NEW.card_id = 'place-edge') != (json_extract(NEW.config, '$.kind') IS 'edge')
   BEGIN SELECT RAISE(ABORT, 'only place-edge is a place of kind edge'); END;
--
CREATE TRIGGER workload_lan_version_INSERT AFTER INSERT ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress')='lan'
      BEGIN UPDATE meta SET value='20' WHERE key='v3_schema_version' AND CAST(value AS INTEGER)<20; END;
--
CREATE TRIGGER workload_lan_version_UPDATE AFTER UPDATE OF config ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress')='lan'
      BEGIN UPDATE meta SET value='20' WHERE key='v3_schema_version' AND CAST(value AS INTEGER)<20; END;
--
CREATE TRIGGER workload_lan_remove BEFORE DELETE ON card_capabilities
      WHEN OLD.capability='workload' AND json_extract(OLD.config,'$.ingress')='lan'
        AND EXISTS (SELECT 1 FROM cards WHERE id=OLD.card_id)
      BEGIN SELECT RAISE(ABORT, 'a LAN workload keeps its LAN ingress'); END;
--
CREATE TRIGGER workload_lan_kept BEFORE UPDATE OF config ON card_capabilities
      WHEN OLD.capability='workload' AND json_extract(OLD.config,'$.ingress') IS 'lan'
        AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'
      BEGIN SELECT RAISE(ABORT, 'a LAN workload keeps its LAN ingress'); END;
--
CREATE TRIGGER workload_lan_not_edge_INSERT BEFORE INSERT ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress') IS 'lan'
        AND (SELECT place_id FROM cards WHERE id=NEW.card_id) IS 'place-edge'
      BEGIN SELECT RAISE(ABORT, 'a LAN workload runs only on a machine'); END;
--
CREATE TRIGGER workload_lan_not_edge_UPDATE BEFORE UPDATE OF config ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress') IS 'lan'
        AND (SELECT place_id FROM cards WHERE id=NEW.card_id) IS 'place-edge'
      BEGIN SELECT RAISE(ABORT, 'a LAN workload runs only on a machine'); END;
--
CREATE TRIGGER workload_lan_move_edge BEFORE UPDATE OF place_id ON cards
      WHEN NEW.place_id IS 'place-edge' AND EXISTS (SELECT 1 FROM card_capabilities w WHERE w.card_id=NEW.id AND w.capability='workload'
    AND json_extract(w.config,'$.ingress') IS 'lan')
      BEGIN SELECT RAISE(ABORT, 'a LAN workload runs only on a machine'); END;
--
CREATE TRIGGER graph_rooms_INSERT AFTER INSERT ON rooms
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,0)||hex(randomblob(8))||substr(value,17)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_rooms_UPDATE AFTER UPDATE ON rooms
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,0)||hex(randomblob(8))||substr(value,17)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_rooms_DELETE AFTER DELETE ON rooms
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,0)||hex(randomblob(8))||substr(value,17)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_cards_INSERT AFTER INSERT ON cards
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,16)||hex(randomblob(8))||substr(value,33)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_cards_UPDATE AFTER UPDATE ON cards
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,16)||hex(randomblob(8))||substr(value,33)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_cards_DELETE AFTER DELETE ON cards
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,16)||hex(randomblob(8))||substr(value,33)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_capabilities_INSERT AFTER INSERT ON card_capabilities
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,32)||hex(randomblob(8))||substr(value,49)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_capabilities_UPDATE AFTER UPDATE ON card_capabilities
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,32)||hex(randomblob(8))||substr(value,49)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_capabilities_DELETE AFTER DELETE ON card_capabilities
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,32)||hex(randomblob(8))||substr(value,49)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_links_INSERT AFTER INSERT ON card_links
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,48)||hex(randomblob(8))||substr(value,65)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_links_UPDATE AFTER UPDATE ON card_links
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,48)||hex(randomblob(8))||substr(value,65)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_links_DELETE AFTER DELETE ON card_links
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,48)||hex(randomblob(8))||substr(value,65)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_tags_INSERT AFTER INSERT ON card_tags
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,64)||hex(randomblob(8))||substr(value,81)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_tags_UPDATE AFTER UPDATE ON card_tags
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,64)||hex(randomblob(8))||substr(value,81)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_card_tags_DELETE AFTER DELETE ON card_tags
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,64)||hex(randomblob(8))||substr(value,81)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_members_INSERT AFTER INSERT ON members
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,80)||hex(randomblob(8))||substr(value,97)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_members_UPDATE AFTER UPDATE ON members
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,80)||hex(randomblob(8))||substr(value,97)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_members_DELETE AFTER DELETE ON members
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,80)||hex(randomblob(8))||substr(value,97)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_member_edges_INSERT AFTER INSERT ON member_edges
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,96)||hex(randomblob(8))||substr(value,113)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_member_edges_UPDATE AFTER UPDATE ON member_edges
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,96)||hex(randomblob(8))||substr(value,113)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_member_edges_DELETE AFTER DELETE ON member_edges
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,96)||hex(randomblob(8))||substr(value,113)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_wires_INSERT AFTER INSERT ON wires
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,112)||hex(randomblob(8))||substr(value,129)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_wires_UPDATE AFTER UPDATE ON wires
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,112)||hex(randomblob(8))||substr(value,129)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_wires_DELETE AFTER DELETE ON wires
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,112)||hex(randomblob(8))||substr(value,129)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER member_generation_insert AFTER INSERT ON members WHEN NEW.verifier='person'
    BEGIN INSERT INTO member_generations VALUES (NEW.id,hex(randomblob(16))); END;
--
CREATE TRIGGER member_generation_change AFTER UPDATE OF verifier,external_id ON members
    WHEN NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id
    BEGIN
      DELETE FROM member_generations WHERE member=OLD.id;
      INSERT INTO member_generations SELECT NEW.id,hex(randomblob(16)) WHERE NEW.verifier='person';
    END;
--
CREATE TRIGGER request_history_close AFTER UPDATE OF closed ON request_parents
    WHEN NEW.closed IN ('denied','stale','expired') BEGIN UPDATE request_history SET failed=1
      WHERE audience=coalesce(json_extract(NEW.frozen,'$.audience'),'') AND expires_at=NEW.expires_at AND id=NEW.id; END;
--
CREATE TRIGGER past_request_delete AFTER DELETE ON past_requests BEGIN DELETE FROM request_history
      WHERE audience=OLD.audience AND expires_at=OLD.expires_at AND id=OLD.id; END;
--
CREATE TRIGGER request_history_delete AFTER DELETE ON request_parents
    WHEN NOT EXISTS (SELECT 1 FROM past_requests WHERE id=OLD.id) BEGIN DELETE FROM request_history
      WHERE audience=coalesce(json_extract(OLD.frozen,'$.audience'),'') AND expires_at=OLD.expires_at AND id=OLD.id; END;
--
CREATE TRIGGER oauth_connection_ends_several AFTER UPDATE OF state ON oauth_connections
    WHEN OLD.state = 'connected' AND NEW.state != 'connected' AND NEW.ended_reason IS NOT 'signed in again'
      AND NEW.member_id IS NOT NULL
    BEGIN UPDATE request_parents SET closed='stale',closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER),attempt=NULL
    WHERE closed IS NULL AND caller=NEW.member_id; END;
--
CREATE TRIGGER oauth_connection_goes_several AFTER DELETE ON oauth_connections
    WHEN OLD.state = 'connected' AND OLD.member_id IS NOT NULL
    BEGIN UPDATE request_parents SET closed='stale',closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER),attempt=NULL
    WHERE closed IS NULL AND caller=OLD.member_id; END;
--
CREATE TRIGGER request_command_retention AFTER UPDATE OF closed ON request_parents
    WHEN NEW.closed='consumed' AND json_extract(NEW.frozen,'$.origin.reference.kind')='command'
    BEGIN
      UPDATE command_receipts SET accepted_at=NEW.closed_at
      WHERE scope='ask:' || json_extract(NEW.frozen,'$.origin.reference.scope')
        AND id=NEW.id AND binding=json_extract(NEW.frozen,'$.origin.reference.binding')
        AND op=json_extract(NEW.frozen,'$.op');
    END;
--
CREATE TRIGGER extended_wire_update BEFORE UPDATE ON wires WHEN OLD.requirements_id IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'Extended Wire requires revision'); END;
--
CREATE TRIGGER immutable_requirements BEFORE UPDATE ON wire_requirements
    BEGIN SELECT RAISE(ABORT, 'Extended Wire requires revision'); END;
--
CREATE TRIGGER extended_wire_cleanup AFTER DELETE ON wires WHEN OLD.requirements_id IS NOT NULL
    BEGIN DELETE FROM wire_requirements WHERE wire_id=OLD.id; END;
--
CREATE TRIGGER extended_approver_cleanup BEFORE DELETE ON members BEGIN
    DELETE FROM wires WHERE requirements_id IN (
      SELECT wire_id FROM wire_requirements, json_each(conditions) r
      WHERE json_extract(r.value,'$.kind')='approval' AND json_extract(r.value,'$.memberId')=OLD.id
    ); END;
--
CREATE TRIGGER graph_wire_requirements_INSERT AFTER INSERT ON wire_requirements
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,128)||hex(randomblob(8))||substr(value,145)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_wire_requirements_UPDATE AFTER UPDATE ON wire_requirements
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,128)||hex(randomblob(8))||substr(value,145)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_wire_requirements_DELETE AFTER DELETE ON wire_requirements
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,128)||hex(randomblob(8))||substr(value,145)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_trust_settings_INSERT AFTER INSERT ON trust_settings
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,144)||hex(randomblob(8))||substr(value,161)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_trust AFTER UPDATE ON trust_settings
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,144)||hex(randomblob(8))||substr(value,161)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
--
CREATE TRIGGER graph_trust_settings_DELETE AFTER DELETE ON trust_settings
        BEGIN UPDATE meta SET value=CASE length(value) WHEN 160
          THEN substr(value,1,144)||hex(randomblob(8))||substr(value,161)
          ELSE hex(randomblob(80)) END WHERE key='graph_revision'; END;
