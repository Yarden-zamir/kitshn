-- The database of kitshn edge-459f69af8d95 (24 December 2026), as `sqlite_master` had it. Never edit it.
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE gateway_routes (
        gateway_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        place_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        routes TEXT NOT NULL CHECK(json_valid(routes) AND json_type(routes)='array'),
        serve_offline INTEGER NOT NULL CHECK(serve_offline IN (0,1)),
        PRIMARY KEY(gateway_id,card_id)
      ) STRICT;
CREATE TABLE oauth_clients (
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
  ) STRICT, WITHOUT ROWID;
CREATE TABLE oauth_connections (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE RESTRICT,
    client_name TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    
    
    issuer TEXT NOT NULL CHECK (length(issuer) > 0),
    resource TEXT NOT NULL CHECK (resource = issuer || '/oauth/mcp'),
    scope TEXT NOT NULL CHECK (scope = 'mcp:read'),
    allows_refresh INTEGER NOT NULL CHECK (allows_refresh IN (0, 1)),
    card_ids TEXT CHECK (card_ids IS NULL OR
    (json_valid(card_ids) AND json_array_length(card_ids) BETWEEN 1 AND 100)) NOT NULL,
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
  ) STRICT, WITHOUT ROWID;
CREATE TABLE oauth_auth_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    state_param TEXT,
    browser_hash TEXT CHECK (length(browser_hash) = 64 AND browser_hash NOT GLOB '*[^0-9a-f]*') NOT NULL,
    
    
    issuer TEXT NOT NULL CHECK (length(issuer) > 0),
    resource TEXT NOT NULL CHECK (resource = issuer || '/oauth/mcp'),
    scope TEXT NOT NULL CHECK (scope = 'mcp:read'),
    allows_refresh INTEGER NOT NULL CHECK (allows_refresh IN (0, 1)),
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
    card_ids TEXT CHECK (card_ids IS NULL OR
    (json_valid(card_ids) AND json_array_length(card_ids) BETWEEN 1 AND 100)),
    grant_expires_at INTEGER CHECK (grant_expires_at > created_at),
    review_hash TEXT,
    code_hash TEXT CHECK (length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
    code_issued_at INTEGER,
    code_expires_at INTEGER,
    code_redeemed_at INTEGER,
    connection_id TEXT REFERENCES oauth_connections (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    CHECK (status NOT IN ('approved_awaiting_return', 'code_issued', 'completed')
      OR (card_ids IS NOT NULL AND grant_expires_at IS NOT NULL))
  ) STRICT, WITHOUT ROWID;
CREATE TABLE oauth_tokens (
    token_hash TEXT CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*') PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES oauth_connections (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    family_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    
    issuer TEXT NOT NULL CHECK (length(issuer) > 0),
    resource TEXT NOT NULL CHECK (resource = issuer || '/oauth/mcp'),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
    rotated_at INTEGER,
    replaced_by TEXT CHECK (length(replaced_by) = 64 AND replaced_by NOT GLOB '*[^0-9a-f]*'),
    revoked_at INTEGER
  ) STRICT, WITHOUT ROWID;
CREATE TABLE client_connections (
    id TEXT PRIMARY KEY, entry TEXT NOT NULL, initiator TEXT NOT NULL,
    expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','waiting','approved','denied','revoked')),
    body TEXT NOT NULL CHECK(json_valid(body))
  );
CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    parent_room_id TEXT REFERENCES rooms (id) ON DELETE RESTRICT CHECK (parent_room_id != id),
    name TEXT NOT NULL
  ) STRICT;
CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    place_id TEXT REFERENCES cards (id) ON DELETE RESTRICT,
    room_id TEXT NOT NULL DEFAULT 'private' REFERENCES rooms (id) ON DELETE RESTRICT,
    name TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    icon TEXT
  ) STRICT;
CREATE TABLE card_icons (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    staged_at INTEGER NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
    bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 102400)
  ) STRICT;
CREATE TABLE card_capabilities (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN ('workload', 'place', 'proxy', 'repo', 'zone', 'values_meta', 'actions', 'data', 'hooks', 'expose', 'accounts')
      OR (capability LIKE 'external:_%')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    config TEXT NOT NULL CHECK (json_valid(config)) CHECK (json_type(config) = 'object'),
    granted_by TEXT REFERENCES members (id) ON DELETE SET NULL,
    PRIMARY KEY (card_id, capability)
  ) STRICT;
CREATE TABLE card_links (
    from_card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    relation TEXT NOT NULL CHECK (relation IN ('uses', 'deploys', 'preview_of')),
    to_card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE RESTRICT,
    config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config) AND json_type(config) = 'object'),
    PRIMARY KEY (from_card_id, relation, to_card_id),
    CHECK (from_card_id != to_card_id)
  ) STRICT;
CREATE TABLE card_tags (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    tag TEXT NOT NULL CHECK (tag IN ('disabled', 'archived')),
    PRIMARY KEY (card_id, tag)
  ) STRICT;
CREATE TABLE capability_sync (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    capability TEXT NOT NULL,
    desired_version INTEGER,
    applied_version INTEGER,
    error TEXT,
    retry_at INTEGER,
    generation TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (card_id, capability)
  ) STRICT;
CREATE TABLE members (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('leaf', 'set')),
    verifier TEXT,
    external_id TEXT,
    body TEXT NOT NULL CHECK (json_valid(body)),
    identity INTEGER NOT NULL DEFAULT 0 CHECK (identity IN (0, 1) AND (identity = 0 OR kind = 'set')),
    managed_by TEXT CHECK (managed_by IS NULL OR (kind = 'set' AND identity = 0 AND json_valid(managed_by))),
    CHECK ((kind = 'leaf' AND verifier IS NOT NULL AND external_id IS NOT NULL)
      OR (kind = 'set' AND verifier IS NULL AND external_id IS NULL)),
    UNIQUE (verifier, external_id)
  ) STRICT;
CREATE TABLE member_edges (
    set_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    PRIMARY KEY (set_id, member_id),
    CHECK (set_id != member_id)
  ) STRICT;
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
  ) STRICT;
CREATE TABLE ui_layout (scope TEXT PRIMARY KEY, body TEXT NOT NULL CHECK (json_valid(body))) STRICT;
CREATE TABLE changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    member TEXT NOT NULL,
    summary TEXT NOT NULL,
    patch TEXT NOT NULL CHECK (json_valid(patch)),
    undoes INTEGER REFERENCES changes (id) ON DELETE SET NULL,
    undo_blocked TEXT
  ) STRICT;
CREATE TABLE jobs (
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
CREATE TABLE cf_objects (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    desired TEXT CHECK (desired IS NULL OR json_valid(desired)),
    applied TEXT CHECK (applied IS NULL OR json_valid(applied)),
    error TEXT,
    retry_at INTEGER,
    PRIMARY KEY (kind, key)
  ) STRICT;
CREATE TABLE "values" (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0, 1)),
    PRIMARY KEY (card_id, key)
  ) STRICT;
CREATE TABLE plugin_kv (
    plugin_kind TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    blob BLOB NOT NULL,
    PRIMARY KEY (plugin_kind, scope_key)
  ) STRICT;
CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/x-icon', 'image/gif', 'image/jpeg', 'image/webp', 'image/svg+xml')),
    bytes BLOB NOT NULL CHECK (length(bytes) <= 102400)
  ) STRICT;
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
CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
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
CREATE TABLE action_schedules (
    card_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    schedule TEXT,
    next_run_at INTEGER,
    trigger TEXT CHECK (trigger IS NULL OR trigger IN ('login', 'wake', 'webhook')),
    last_run_at INTEGER,
    last_job_id TEXT,
    last_outcome TEXT,
    last_status TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'failing')),
    last_checked_at INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    last_error TEXT,
    PRIMARY KEY (card_id, action_name),
    CHECK ((schedule IS NULL) = (next_run_at IS NULL)),
    CHECK (schedule IS NOT NULL OR trigger IS NOT NULL)
  ) STRICT;
CREATE TABLE event_subscriptions (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('room', 'card')),
    subject_id TEXT NOT NULL,
    spec TEXT NOT NULL CHECK (json_valid(spec)) CHECK (json_type(spec) = 'object'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    retired_at INTEGER
  ) STRICT, WITHOUT ROWID;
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
    updated_at INTEGER NOT NULL,
    fallback INTEGER NOT NULL DEFAULT 0 CHECK (fallback IN (0, 1)),
    subscription_version INTEGER NOT NULL DEFAULT 1 CHECK (subscription_version > 0),
    target TEXT NOT NULL DEFAULT 'machine' CHECK (target IN ('machine', 'edge-op', 'edge-fallback')),
    attempts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attempts) AND json_type(attempts) = 'array'),
    receipt TEXT,
    command_id TEXT,
    parent_execution_id TEXT,
    debounce_key TEXT,
    throttle_key TEXT,
    UNIQUE (subscription_id, event_source, event_id),
    CHECK ((state = 'leased') = (lease_until IS NOT NULL)),
    CHECK (state != 'pending' OR next_at IS NOT NULL)
  ) STRICT, WITHOUT ROWID;
CREATE TABLE job_causes (
    job_id TEXT PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth >= 0)
  ) STRICT, WITHOUT ROWID;
CREATE TABLE site_drops (
    caller TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, request_id TEXT NOT NULL, card_id TEXT, room TEXT NOT NULL,
    audience TEXT NOT NULL, binding TEXT NOT NULL, principal TEXT NOT NULL, draft TEXT, ask_id TEXT, created INTEGER NOT NULL,
    PRIMARY KEY(caller,request_id)
  ) STRICT, WITHOUT ROWID;
CREATE TABLE public_pages (
    host TEXT PRIMARY KEY, card TEXT NOT NULL, stamp TEXT, id TEXT NOT NULL, until_ms INTEGER NOT NULL,
    prior TEXT NOT NULL DEFAULT '[]', keep_until INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK(state IN ('writing','live','closing','draining','closed')), due INTEGER
  ) STRICT, WITHOUT ROWID;
CREATE TABLE site_heads(card_id TEXT PRIMARY KEY, revision TEXT NOT NULL);
CREATE TABLE site_file_publications (
    card_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    staging TEXT,
    active TEXT,
    logical_key TEXT
  ) STRICT, WITHOUT ROWID;
CREATE TABLE run_restarts (
    request TEXT PRIMARY KEY,
    run TEXT NOT NULL CHECK (json_valid(run)),
    restart TEXT NOT NULL CHECK (json_valid(restart)),
    due INTEGER GENERATED ALWAYS AS (json_extract(restart,'$.due')) VIRTUAL
  ) STRICT;
CREATE TABLE deploy_starts (
    card_id TEXT PRIMARY KEY, job TEXT NOT NULL, op TEXT NOT NULL, caller TEXT NOT NULL, plan TEXT NOT NULL, live TEXT, approval TEXT,
    state TEXT NOT NULL CHECK (state IN ('staging','activating')),
    upload TEXT, uploaded INTEGER NOT NULL DEFAULT 0, upload_ends INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE site_releases (
    revision TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    caller TEXT NOT NULL, request_id TEXT NOT NULL, manifest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('staging','activating','routing','cleanup','confirmed')),
    current INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL, files TEXT, activated TEXT, socket TEXT, routed_at INTEGER,data_ready INTEGER NOT NULL DEFAULT 0,
    UNIQUE(caller,card_id,request_id)
  );
CREATE TABLE command_receipts (
    scope TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    op TEXT NOT NULL,
    binding TEXT NOT NULL,
    accepted_at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('unknown','committed','confirmed')),
    result TEXT CHECK (result IS NULL OR json_valid(result))
  ) STRICT, WITHOUT ROWID;
CREATE TABLE value_expiry_state (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    last_warned_state TEXT NOT NULL CHECK (last_warned_state IN ('ok', 'expiring_window', 'expiring_24h', 'expired')),
    PRIMARY KEY (card_id, key)
  ) STRICT, WITHOUT ROWID;
CREATE INDEX wires_ends_at ON wires (ends_at) WHERE ends_at IS NOT NULL;
CREATE INDEX wires_target ON wires (target_kind, target_id);
CREATE INDEX wires_who ON wires (who);
CREATE INDEX cards_room ON cards (room_id);
CREATE INDEX rooms_parent ON rooms (parent_room_id);
CREATE INDEX member_edges_member ON member_edges (member_id);
CREATE INDEX changes_at ON changes (at);
CREATE INDEX jobs_place_state ON jobs (place_id, state);
CREATE INDEX jobs_created_at ON jobs (created_at);
CREATE INDEX asks_state_expires ON asks (state, expires_at);
CREATE UNIQUE INDEX asks_pending_dedupe ON asks (caller, target, shape, args_hash) WHERE state = 'pending';
CREATE INDEX passes_expires ON passes (expires_at);
CREATE INDEX offline_drops_place ON offline_drops (place_id, state);
CREATE INDEX offline_drops_expires ON offline_drops (expires_at);
CREATE INDEX card_links_to ON card_links (to_card_id);
CREATE INDEX card_capabilities_capability ON card_capabilities (capability);
CREATE INDEX capability_sync_retry ON capability_sync (retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX capability_pending ON capability_sync (card_id, capability) WHERE desired_version IS NULL OR applied_version IS NULL OR applied_version != desired_version;
CREATE INDEX action_schedules_next ON action_schedules (next_run_at);
CREATE INDEX action_schedules_trigger ON action_schedules (trigger) WHERE trigger IS NOT NULL;
CREATE INDEX deliveries_next ON deliveries (next_at) WHERE state = 'pending';
CREATE INDEX deliveries_lease ON deliveries (lease_until) WHERE state = 'leased';
CREATE INDEX site_visible ON site_releases(card_id,revision DESC) WHERE current=1 OR state IN ('staging','activating');
CREATE UNIQUE INDEX site_current ON site_releases(card_id) WHERE current=1;
CREATE INDEX live_session_jobs ON jobs (place_id,id) WHERE state IN ('queued','running') AND place_id IS NOT NULL AND json_type(progress, '$.sessions')='array';
CREATE INDEX receipt_age ON command_receipts (accepted_at);
CREATE INDEX changes_undoes ON changes (undoes) WHERE undoes IS NOT NULL;
CREATE INDEX jobs_failed ON jobs (created_at DESC, id DESC) WHERE state = 'failed' OR state = 'lost';
CREATE INDEX deliveries_retention ON deliveries (updated_at) WHERE state NOT IN ('pending', 'leased');
CREATE INDEX card_icons_card ON card_icons (card_id);
CREATE INDEX clients_state ON client_connections(state,expires_at);
CREATE INDEX clients_initiator ON client_connections(initiator,entry,state);
CREATE INDEX pending_drops ON site_drops(caller,created DESC) WHERE draft IS NOT NULL;
CREATE INDEX run_restarts_due ON run_restarts(due) WHERE due IS NOT NULL;
CREATE INDEX deliveries_queue ON deliveries (subscription_id, state, target, place_id, next_at, created_at);
CREATE INDEX deliveries_concurrency ON deliveries (subscription_id, concurrency_key) WHERE state IN ('pending', 'leased') AND concurrency_key != '';
CREATE INDEX deliveries_debounce ON deliveries (subscription_id, debounce_key) WHERE state = 'pending' AND attempt = 0 AND debounce_key IS NOT NULL;
CREATE INDEX deliveries_throttle ON deliveries (subscription_id, throttle_key, subscription_version, created_at) WHERE state != 'dropped' AND throttle_key IS NOT NULL;
CREATE INDEX deliveries_stopping ON deliveries (next_at) WHERE state NOT IN ('pending', 'leased') AND next_at IS NOT NULL;
CREATE INDEX deliveries_start_by ON deliveries (start_by) WHERE state = 'pending' AND start_by IS NOT NULL;
CREATE INDEX oauth_clients_idle ON oauth_clients (last_used_at);
CREATE INDEX oauth_auth_req_initiator ON oauth_auth_requests (initiator_id, status, expires_at);
CREATE INDEX oauth_auth_req_expires ON oauth_auth_requests (expires_at)
    WHERE status NOT IN ('completed', 'denied', 'expired');
CREATE UNIQUE INDEX oauth_auth_req_code ON oauth_auth_requests (code_hash) WHERE code_hash IS NOT NULL;
CREATE INDEX oauth_connections_state ON oauth_connections (state, expires_at);
CREATE INDEX oauth_connections_grantor ON oauth_connections (granted_by, state);
CREATE INDEX oauth_tokens_conn ON oauth_tokens (connection_id, kind) WHERE revoked_at IS NULL;
CREATE INDEX oauth_tokens_family ON oauth_tokens (family_id) WHERE revoked_at IS NULL;
CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);
CREATE INDEX page_alarm ON public_pages(due) WHERE due IS NOT NULL;
CREATE INDEX cf_retry ON cf_objects(retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX cf_access_host ON cf_objects(CASE WHEN instr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),':')>1 THEN lower(substr(substr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),instr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),':')+1),1,instr(substr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),instr((CASE WHEN kind='access_app' THEN key WHEN kind='cf-access' AND key GLOB 'app:*' THEN substr(key,5) END),':')+1)||'/','/')-1)) END) WHERE kind IN ('access_app','cf-access') AND json_type(applied,'$.aud')='text' AND json_extract(applied,'$.aud')!='';
CREATE INDEX jobs_running_service ON jobs(id) WHERE state='running' AND ((kind='deploy' AND summary='service.apply') OR (kind='teardown' AND summary='service.remove'));
CREATE INDEX jobs_card_created ON jobs(card_id,created_at DESC);
CREATE INDEX jobs_backup ON jobs(card_id,created_at DESC,id) WHERE kind='backup' AND state='succeeded' AND card_id IS NOT NULL;
CREATE INDEX jobs_active ON jobs(created_at DESC,id DESC) WHERE state IN ('queued', 'running');
CREATE INDEX jobs_placement ON jobs(card_id,COALESCE(ended_at,created_at)) WHERE (kind IN ('deploy','rollback','teardown') OR (kind='session' AND summary='service.publish'))
    AND summary IS NOT 'site.deploy_bundle' AND card_id IS NOT NULL AND state IN ('running','queued','succeeded');
CREATE INDEX changes_answers ON changes(summary) WHERE summary GLOB 'ask.answer *';
CREATE INDEX passes_job ON passes(job_id);
CREATE INDEX asks_page ON asks(json_extract(spec,'$.publish.cardId')) WHERE json_extract(spec,'$.publish.cardId') IS NOT NULL;
CREATE INDEX site_card ON site_releases(card_id);
CREATE INDEX asks_release ON asks(json_extract(spec,'$.releaseRequest')) WHERE json_extract(spec,'$.releaseRequest') IS NOT NULL;
CREATE INDEX asks_app ON asks(json_extract(spec,'$.app'),created_at) WHERE json_extract(spec,'$.app') IS NOT NULL;
CREATE INDEX asks_run ON asks(json_extract(spec,'$.repoRun.runId')) WHERE json_extract(spec,'$.repoRun.runId') IS NOT NULL;
CREATE INDEX asks_waiting ON asks(expires_at) WHERE state='approved' AND (json_extract(spec,'$.usedAt') IS NULL OR json_extract(spec,'$.publish') IS NOT NULL);
CREATE INDEX asks_versions ON asks(json_extract(spec,'$.answer.until')) WHERE json_extract(spec,'$.answer.until') IS NOT NULL;
CREATE TRIGGER rooms_depth_insert BEFORE INSERT ON rooms
   WHEN NEW.parent_room_id IS NOT NULL
     AND (SELECT parent_room_id FROM rooms WHERE id = NEW.parent_room_id) IS NOT NULL
   BEGIN SELECT RAISE(ABORT, 'room depth: the parent is a folder'); END;
CREATE TRIGGER rooms_depth_update BEFORE UPDATE OF parent_room_id ON rooms
   WHEN NEW.parent_room_id IS NOT NULL
   BEGIN
     SELECT RAISE(ABORT, 'room depth: the parent is a folder')
       WHERE (SELECT parent_room_id FROM rooms WHERE id = NEW.parent_room_id) IS NOT NULL;
     SELECT RAISE(ABORT, 'room depth: the room has folders')
       WHERE EXISTS (SELECT 1 FROM rooms WHERE parent_room_id = NEW.id);
   END;
CREATE TRIGGER rooms_private_delete BEFORE DELETE ON rooms WHEN OLD.id = 'private'
   BEGIN SELECT RAISE(ABORT, 'the private room stays'); END;
CREATE TRIGGER wires_target_insert BEFORE INSERT ON wires WHEN NOT (CASE NEW.target_kind
  WHEN 'room' THEN EXISTS (SELECT 1 FROM rooms WHERE id = NEW.target_id)
  ELSE EXISTS (SELECT 1 FROM cards WHERE id = NEW.target_id) END)
   BEGIN SELECT RAISE(ABORT, 'wire target does not exist'); END;
CREATE TRIGGER wires_target_update BEFORE UPDATE OF target_kind, target_id ON wires
   WHEN NOT (CASE NEW.target_kind
  WHEN 'room' THEN EXISTS (SELECT 1 FROM rooms WHERE id = NEW.target_id)
  ELSE EXISTS (SELECT 1 FROM cards WHERE id = NEW.target_id) END)
   BEGIN SELECT RAISE(ABORT, 'wire target does not exist'); END;
CREATE TRIGGER wires_private_insert BEFORE INSERT ON wires
   WHEN NEW.target_kind = 'room' AND NEW.target_id = 'private'
   BEGIN SELECT RAISE(ABORT, 'the private room has no wires'); END;
CREATE TRIGGER wires_private_update BEFORE UPDATE OF target_kind, target_id ON wires
   WHEN NEW.target_kind = 'room' AND NEW.target_id = 'private'
   BEGIN SELECT RAISE(ABORT, 'the private room has no wires'); END;
CREATE TRIGGER rooms_wires_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM wires WHERE target_kind = 'room' AND target_id = OLD.id; END;
CREATE TRIGGER cards_wires_delete AFTER DELETE ON cards
   BEGIN DELETE FROM wires WHERE target_kind = 'card' AND target_id = OLD.id; END;
CREATE TRIGGER member_edges_set_insert BEFORE INSERT ON member_edges
   WHEN (SELECT kind FROM members WHERE id = NEW.set_id) != 'set'
   BEGIN SELECT RAISE(ABORT, 'member edge: the parent is not a set'); END;
CREATE TRIGGER member_edges_cycle_insert BEFORE INSERT ON member_edges
   WHEN EXISTS (WITH RECURSIVE reached (id) AS (
    SELECT NEW.member_id UNION SELECT e.member_id FROM member_edges e JOIN reached r ON e.set_id = r.id
  ) SELECT 1 FROM reached WHERE id = NEW.set_id)
   BEGIN SELECT RAISE(ABORT, 'member edge: cycle'); END;
CREATE TRIGGER member_edges_no_update BEFORE UPDATE ON member_edges
   BEGIN SELECT RAISE(ABORT, 'member edge: delete and insert instead'); END;
CREATE TRIGGER members_kind_update BEFORE UPDATE OF kind ON members WHEN NEW.kind != OLD.kind
   BEGIN SELECT RAISE(ABORT, 'member kind does not change'); END;
CREATE TRIGGER rooms_top_delete BEFORE DELETE ON rooms WHEN OLD.id = 'kitshn'
   BEGIN SELECT RAISE(ABORT, 'the kitshn room stays'); END;
CREATE TRIGGER members_everyone_delete BEFORE DELETE ON members WHEN OLD.id = 'everyone'
   BEGIN SELECT RAISE(ABORT, 'the everyone member stays'); END;
CREATE TRIGGER members_everyone_update BEFORE UPDATE ON members WHEN OLD.id = 'everyone'
   BEGIN SELECT RAISE(ABORT, 'the everyone member does not change'); END;
CREATE TRIGGER members_everyone_verifier BEFORE INSERT ON members
   WHEN NEW.verifier = 'everyone' AND NEW.id != 'everyone'
   BEGIN SELECT RAISE(ABORT, 'only the everyone member has the everyone verifier'); END;
CREATE TRIGGER members_everyone_verifier_update BEFORE UPDATE OF verifier ON members
   WHEN NEW.verifier = 'everyone' AND NEW.id != 'everyone'
   BEGIN SELECT RAISE(ABORT, 'only the everyone member has the everyone verifier'); END;
CREATE TRIGGER members_identity_update BEFORE UPDATE OF identity ON members WHEN NEW.identity != OLD.identity
   BEGIN SELECT RAISE(ABORT, 'member kind does not change'); END;
CREATE TRIGGER member_edges_identity_leaf BEFORE INSERT ON member_edges
   WHEN (SELECT identity FROM members WHERE id = NEW.set_id) = 1
     AND (NEW.member_id = 'everyone' OR (SELECT kind FROM members WHERE id = NEW.member_id) != 'leaf')
   BEGIN SELECT RAISE(ABORT, 'member edge: an identity holds only leaves'); END;
CREATE TRIGGER member_edges_one_identity BEFORE INSERT ON member_edges
   WHEN (SELECT identity FROM members WHERE id = NEW.set_id) = 1 AND EXISTS (
     SELECT 1 FROM member_edges e JOIN members m ON m.id = e.set_id WHERE e.member_id = NEW.member_id AND m.identity = 1)
   BEGIN SELECT RAISE(ABORT, 'member edge: the leaf sits in another identity'); END;
CREATE TRIGGER cards_place_edge_delete BEFORE DELETE ON cards WHEN OLD.id = 'place-edge'
   BEGIN SELECT RAISE(ABORT, 'the place-edge card stays'); END;
CREATE TRIGGER card_capabilities_place_edge_delete BEFORE DELETE ON card_capabilities
   WHEN OLD.card_id = 'place-edge' AND OLD.capability = 'place'
   BEGIN SELECT RAISE(ABORT, 'the place-edge card stays a place'); END;
CREATE TRIGGER card_capabilities_place_edge_kind BEFORE UPDATE OF config ON card_capabilities
   WHEN NEW.capability = 'place' AND (NEW.card_id = 'place-edge') != (json_extract(NEW.config, '$.kind') IS 'edge')
   BEGIN SELECT RAISE(ABORT, 'only place-edge is a place of kind edge'); END;
CREATE TRIGGER card_capabilities_place_edge_kind_insert BEFORE INSERT ON card_capabilities
   WHEN NEW.capability = 'place' AND (NEW.card_id = 'place-edge') != (json_extract(NEW.config, '$.kind') IS 'edge')
   BEGIN SELECT RAISE(ABORT, 'only place-edge is a place of kind edge'); END;
CREATE TRIGGER members_managed_update BEFORE UPDATE OF managed_by ON members
   WHEN NEW.managed_by IS NOT OLD.managed_by
   BEGIN SELECT RAISE(ABORT, 'an automated set keeps its owner'); END;
CREATE TRIGGER members_managed_delete BEFORE DELETE ON members WHEN OLD.managed_by IS NOT NULL
   BEGIN SELECT RAISE(ABORT, 'an automated set stays'); END;
CREATE TRIGGER members_deploy_set_delete BEFORE DELETE ON members WHEN OLD.id = 'label:deploy'
   BEGIN SELECT RAISE(ABORT, 'the set Deploy machines stays'); END;
CREATE TRIGGER cards_subscriptions_delete AFTER DELETE ON cards
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'card' AND subject_id = OLD.id; END;
CREATE TRIGGER rooms_subscriptions_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'room' AND subject_id = OLD.id; END;
CREATE TRIGGER graph_rooms_INSERT AFTER INSERT ON rooms
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_rooms_UPDATE AFTER UPDATE ON rooms
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_rooms_DELETE AFTER DELETE ON rooms
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_cards_INSERT AFTER INSERT ON cards
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_cards_UPDATE AFTER UPDATE ON cards
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_cards_DELETE AFTER DELETE ON cards
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_capabilities_INSERT AFTER INSERT ON card_capabilities
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_capabilities_UPDATE AFTER UPDATE ON card_capabilities
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_capabilities_DELETE AFTER DELETE ON card_capabilities
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_links_INSERT AFTER INSERT ON card_links
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_links_UPDATE AFTER UPDATE ON card_links
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_links_DELETE AFTER DELETE ON card_links
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_tags_INSERT AFTER INSERT ON card_tags
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_tags_UPDATE AFTER UPDATE ON card_tags
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_card_tags_DELETE AFTER DELETE ON card_tags
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_members_INSERT AFTER INSERT ON members
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_members_UPDATE AFTER UPDATE ON members
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_members_DELETE AFTER DELETE ON members
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_member_edges_INSERT AFTER INSERT ON member_edges
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_member_edges_UPDATE AFTER UPDATE ON member_edges
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_member_edges_DELETE AFTER DELETE ON member_edges
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_wires_INSERT AFTER INSERT ON wires
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_wires_UPDATE AFTER UPDATE ON wires
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_wires_DELETE AFTER DELETE ON wires
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER deliveries_job_delete AFTER DELETE ON deliveries WHEN OLD.attempt > 0
    BEGIN UPDATE jobs SET state = 'canceled', ended_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
      WHERE id = OLD.id || '_' || OLD.attempt AND state = 'running'; END;
CREATE TRIGGER member_edges_no_oauth BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'oauth'
    BEGIN SELECT RAISE(ABORT, 'OAuth Members cannot join sets or identities'); END;
CREATE TRIGGER members_no_oauth_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'oauth' OR NEW.verifier = 'oauth')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN SELECT RAISE(ABORT, 'OAuth Members cannot change identity'); END;
CREATE TRIGGER member_edges_no_proxy_token BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'proxy_token'
    BEGIN SELECT RAISE(ABORT, 'Proxy token Members cannot join sets or identities'); END;
CREATE TRIGGER members_no_proxy_token_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'proxy_token' OR NEW.verifier = 'proxy_token')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN SELECT RAISE(ABORT, 'Proxy token Members cannot change identity'); END;
CREATE TRIGGER members_kernel_sets_insert AFTER INSERT ON members WHEN NEW.kind = 'leaf'
   BEGIN INSERT INTO member_edges (set_id, member_id) SELECT 'all:people', NEW.id
     WHERE NEW.verifier = 'person' AND NOT (json_extract(NEW.body, '$.guest') IS 1) AND EXISTS (SELECT 1 FROM members WHERE id = 'all:people');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:machines', NEW.id
     WHERE NEW.verifier = 'place' AND instr(NEW.external_id, '/') = 0 AND EXISTS (SELECT 1 FROM members WHERE id = 'all:machines');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:repos', NEW.id
     WHERE NEW.verifier = 'repo' AND EXISTS (SELECT 1 FROM members WHERE id = 'all:repos'); END;
CREATE TRIGGER members_kernel_sets_update AFTER UPDATE OF verifier, external_id, body ON members
   WHEN NEW.kind = 'leaf' AND (NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id
     OR (json_extract(NEW.body, '$.guest') IS 1) IS NOT (json_extract(OLD.body, '$.guest') IS 1))
   BEGIN
     DELETE FROM member_edges WHERE member_id = NEW.id AND set_id IN ('all:people', 'all:machines', 'all:repos');
     INSERT INTO member_edges (set_id, member_id) SELECT 'all:people', NEW.id
     WHERE NEW.verifier = 'person' AND NOT (json_extract(NEW.body, '$.guest') IS 1) AND EXISTS (SELECT 1 FROM members WHERE id = 'all:people');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:machines', NEW.id
     WHERE NEW.verifier = 'place' AND instr(NEW.external_id, '/') = 0 AND EXISTS (SELECT 1 FROM members WHERE id = 'all:machines');
INSERT INTO member_edges (set_id, member_id) SELECT 'all:repos', NEW.id
     WHERE NEW.verifier = 'repo' AND EXISTS (SELECT 1 FROM members WHERE id = 'all:repos');
   END;
CREATE TRIGGER member_edges_no_guest BEFORE INSERT ON member_edges
   WHEN EXISTS (SELECT 1 FROM members m WHERE m.id = NEW.member_id AND (json_extract(m.body, '$.guest') IS 1))
   BEGIN SELECT RAISE(ABORT, 'a guest joins no set or identity'); END;
CREATE TRIGGER members_guest_is_person BEFORE INSERT ON members
   WHEN (json_extract(NEW.body, '$.guest') IS 1) AND NEW.verifier IS NOT 'person'
   BEGIN SELECT RAISE(ABORT, 'only a person is a guest'); END;
CREATE TRIGGER members_guest_leaves_sets BEFORE UPDATE OF body ON members
   WHEN (json_extract(NEW.body, '$.guest') IS 1) AND NOT (json_extract(OLD.body, '$.guest') IS 1)
     AND EXISTS (SELECT 1 FROM member_edges e WHERE e.member_id = NEW.id AND e.set_id NOT IN ('all:people', 'all:machines', 'all:repos'))
   BEGIN SELECT RAISE(ABORT, 'a guest joins no set or identity'); END;
CREATE TRIGGER gateway_review_delete AFTER DELETE ON cards
    BEGIN DELETE FROM meta WHERE key='gateway-review:'||OLD.id; END;
CREATE TRIGGER routes_move AFTER UPDATE OF place_id ON cards
    WHEN OLD.place_id IS NOT NEW.place_id BEGIN
      DELETE FROM gateway_routes WHERE card_id=OLD.id;
      DELETE FROM meta WHERE key='gateway-review:'||OLD.id; END;
CREATE TRIGGER routes_preview AFTER INSERT ON card_links
    WHEN NEW.relation='preview_of' BEGIN
      DELETE FROM gateway_routes WHERE card_id=NEW.from_card_id;
      DELETE FROM meta WHERE key='gateway-review:'||NEW.from_card_id; END;
CREATE TRIGGER routes_DELETE AFTER DELETE ON card_capabilities
      WHEN OLD.capability IN ('workload','place')
      BEGIN DELETE FROM gateway_routes WHERE OLD.card_id IN (card_id,place_id,gateway_id);
      DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END;
CREATE TRIGGER routes_workload_config AFTER UPDATE OF config ON card_capabilities
      WHEN OLD.capability='workload'
        AND (json_extract(OLD.config,'$.driver') IS NOT json_extract(NEW.config,'$.driver')
          OR (json_extract(OLD.config,'$.ingress') IS 'lan' AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'))
      BEGIN DELETE FROM gateway_routes WHERE OLD.card_id IN (card_id,place_id,gateway_id);
      DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END;
CREATE TRIGGER routes_place_ingress AFTER UPDATE OF config ON card_capabilities
      WHEN OLD.capability='place' AND json_extract(OLD.config,'$.ingress') IS 'lan' AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'
      BEGIN DELETE FROM gateway_routes WHERE OLD.card_id IN (card_id,gateway_id)
        OR (place_id=OLD.card_id AND NOT EXISTS (SELECT 1 FROM card_capabilities w
          WHERE w.card_id=gateway_routes.card_id AND w.capability='workload'
            AND json_extract(w.config,'$.ingress') IS 'lan'));
      DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END;
CREATE TRIGGER routes_place_client AFTER UPDATE OF config ON card_capabilities
      WHEN OLD.capability='place' AND json_extract(OLD.config,'$.machine.clientId') IS NOT json_extract(NEW.config,'$.machine.clientId')
      BEGIN DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END;
CREATE TRIGGER missing_app_delete AFTER DELETE ON cards
      BEGIN DELETE FROM plugin_kv WHERE plugin_kind='missing-app' AND scope_key=OLD.id; END;
CREATE TRIGGER workload_lan_version_INSERT AFTER INSERT ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress')='lan'
      BEGIN UPDATE meta SET value='20' WHERE key='v3_schema_version' AND CAST(value AS INTEGER)<20; END;
CREATE TRIGGER workload_lan_version_UPDATE AFTER UPDATE OF config ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress')='lan'
      BEGIN UPDATE meta SET value='20' WHERE key='v3_schema_version' AND CAST(value AS INTEGER)<20; END;
CREATE TRIGGER workload_lan_remove BEFORE DELETE ON card_capabilities
      WHEN OLD.capability='workload' AND json_extract(OLD.config,'$.ingress')='lan'
        AND EXISTS (SELECT 1 FROM cards WHERE id=OLD.card_id)
      BEGIN SELECT RAISE(ABORT, 'a LAN workload keeps its LAN ingress'); END;
CREATE TRIGGER workload_lan_kept BEFORE UPDATE OF config ON card_capabilities
      WHEN OLD.capability='workload' AND json_extract(OLD.config,'$.ingress') IS 'lan'
        AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'
      BEGIN SELECT RAISE(ABORT, 'a LAN workload keeps its LAN ingress'); END;
CREATE TRIGGER workload_lan_not_edge_INSERT BEFORE INSERT ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress') IS 'lan'
        AND (SELECT place_id FROM cards WHERE id=NEW.card_id) IS 'place-edge'
      BEGIN SELECT RAISE(ABORT, 'a LAN workload runs only on a machine'); END;
CREATE TRIGGER workload_lan_not_edge_UPDATE BEFORE UPDATE OF config ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress') IS 'lan'
        AND (SELECT place_id FROM cards WHERE id=NEW.card_id) IS 'place-edge'
      BEGIN SELECT RAISE(ABORT, 'a LAN workload runs only on a machine'); END;
CREATE TRIGGER workload_lan_move_edge BEFORE UPDATE OF place_id ON cards
      WHEN NEW.place_id IS 'place-edge' AND EXISTS (SELECT 1 FROM card_capabilities w WHERE w.card_id=NEW.id AND w.capability='workload'
    AND json_extract(w.config,'$.ingress') IS 'lan')
      BEGIN SELECT RAISE(ABORT, 'a LAN workload runs only on a machine'); END;
CREATE TRIGGER public_pages_meta_INSERT AFTER INSERT ON meta
    WHEN (NEW.key='graph_revision' OR (NEW.key='pause_mode' AND (NEW.value='lockdown'))) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_meta_UPDATE AFTER UPDATE ON meta
    WHEN (NEW.key='graph_revision' OR (NEW.key='pause_mode' AND (OLD.value='lockdown' OR NEW.value='lockdown'))) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_meta_DELETE AFTER DELETE ON meta
    WHEN (OLD.key='graph_revision' OR (OLD.key='pause_mode' AND (OLD.value='lockdown'))) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_site_heads_INSERT AFTER INSERT ON site_heads
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_site_heads_UPDATE AFTER UPDATE ON site_heads
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_site_heads_DELETE AFTER DELETE ON site_heads
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_site_file_publications_INSERT AFTER INSERT ON site_file_publications
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_site_file_publications_UPDATE AFTER UPDATE ON site_file_publications
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_pages_site_file_publications_DELETE AFTER DELETE ON site_file_publications
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='everyone') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='everyone')) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_signout_INSERT AFTER INSERT ON meta
  WHEN NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0 AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
  BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER public_signout_UPDATE AFTER UPDATE ON meta
  WHEN NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0 AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
  BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END;
CREATE TRIGGER policy_cf_objects_INSERT AFTER INSERT ON cf_objects
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_cf_objects_UPDATE AFTER UPDATE ON cf_objects
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_cf_objects_DELETE AFTER DELETE ON cf_objects
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_gateway_routes_INSERT AFTER INSERT ON gateway_routes
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_gateway_routes_UPDATE AFTER UPDATE ON gateway_routes
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_gateway_routes_DELETE AFTER DELETE ON gateway_routes
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_client_connections_INSERT AFTER INSERT ON client_connections
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_client_connections_UPDATE AFTER UPDATE ON client_connections
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_client_connections_DELETE AFTER DELETE ON client_connections
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_event_subscriptions_INSERT AFTER INSERT ON event_subscriptions
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_event_subscriptions_UPDATE AFTER UPDATE ON event_subscriptions
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_event_subscriptions_DELETE AFTER DELETE ON event_subscriptions
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_capability_sync_INSERT AFTER INSERT ON capability_sync
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_capability_sync_UPDATE AFTER UPDATE ON capability_sync
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_capability_sync_DELETE AFTER DELETE ON capability_sync
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_plugin_kv_INSERT AFTER INSERT ON plugin_kv
        WHEN (NEW.plugin_kind='daemon-exposures') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_plugin_kv_UPDATE AFTER UPDATE ON plugin_kv
        WHEN (OLD.plugin_kind='daemon-exposures') OR (NEW.plugin_kind='daemon-exposures') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_plugin_kv_DELETE AFTER DELETE ON plugin_kv
        WHEN (OLD.plugin_kind='daemon-exposures') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_jobs_INSERT AFTER INSERT ON jobs
        WHEN (NEW.state IN ('queued','running') AND NEW.place_id IS NOT NULL AND json_type(NEW.progress,'$.sessions')='array') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_jobs_UPDATE AFTER UPDATE ON jobs
        WHEN (OLD.state IN ('queued','running') AND OLD.place_id IS NOT NULL AND json_type(OLD.progress,'$.sessions')='array') OR (NEW.state IN ('queued','running') AND NEW.place_id IS NOT NULL AND json_type(NEW.progress,'$.sessions')='array') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_jobs_DELETE AFTER DELETE ON jobs
        WHEN (OLD.state IN ('queued','running') AND OLD.place_id IS NOT NULL AND json_type(OLD.progress,'$.sessions')='array') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_meta_INSERT AFTER INSERT ON meta
        WHEN (NEW.key IN ('identity-projection-drain','v3_schema_version','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR NEW.key GLOB 'site-hook-client:*') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_meta_UPDATE AFTER UPDATE ON meta
        WHEN (OLD.key IN ('identity-projection-drain','v3_schema_version','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR OLD.key GLOB 'site-hook-client:*') OR (NEW.key IN ('identity-projection-drain','v3_schema_version','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR NEW.key GLOB 'site-hook-client:*') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER policy_meta_DELETE AFTER DELETE ON meta
        WHEN (OLD.key IN ('identity-projection-drain','v3_schema_version','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR OLD.key GLOB 'site-hook-client:*') BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END;
CREATE TRIGGER graph_schema_INSERT AFTER INSERT ON meta
      WHEN NEW.key IN ('v3_schema_version','v3_additions')
      BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_schema_UPDATE AFTER UPDATE ON meta
      WHEN NEW.key IN ('v3_schema_version','v3_additions')
      BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
CREATE TRIGGER graph_schema_DELETE AFTER DELETE ON meta
      WHEN OLD.key IN ('v3_schema_version','v3_additions')
      BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END;
