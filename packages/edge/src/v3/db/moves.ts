// What becomes of each table, and of each kind of entry in `meta` and `plugin_kv`, when kitshn comes back from a copy of
// itself (kernel/copy.ts). A table or a kind without an answer here does not compile.
//
// The rule: what a person decided moves, and so does the evidence that nothing else can give again. Nothing moves that
// ends by itself, that kitshn finds out again, or that lets somebody in.
import type { IDENTITY_TABLES, PRIVATE_IDENTITY_TABLES } from "./identity-migration.ts";
import type { TableName } from "./schema.ts";

/**
 * `moves`: into the copy, and back from it into every installation.
 * `account`: the same, but it names things of one Cloudflare account, so it comes back only there.
 * `again`: not in a copy, because kitshn makes it or finds it out again.
 * `never`: not in a copy, because it ends by itself, belongs to this one database, or opens something.
 */
export type Fate = "moves" | "account" | "again" | "never";

/** The entries of these two tables have a fate each. */
type ByKind = "by kind";

export const TABLE_FATES = {
  meta: "by kind",
  plugin_kv: "by kind",
  rooms: "moves",
  cards: "moves",
  card_icons: "moves",
  card_capabilities: "moves",
  card_links: "moves",
  card_tags: "moves",
  // Without the Members of an app connection or a proxy token, and without their Wires (kernel/copy.ts).
  members: "moves",
  member_edges: "moves",
  wires: "moves",
  wire_requirements: "moves",
  trust_settings: "moves",
  event_subscriptions: "moves",
  ui_layout: "moves",
  // Encrypted as they are stored, with a key from KITSHN_STORES_KEY.
  values: "moves",
  site_heads: "moves",
  site_releases: "moves",
  site_file_publications: "moves",
  cf_objects: "account",
  capability_sync: "again",
  action_schedules: "again",
  value_expiry_state: "again",
  public_pages: "again",
  member_generations: "again",
  // Only favicons that kitshn fetched. A custom icon is in `card_icons`.
  blobs: "again",
  changes: "never",
  jobs: "never",
  job_causes: "never",
  commit_checks: "never",
  asks: "never",
  run_restarts: "never",
  deploy_starts: "never",
  /** As the requests. Another kitshn makes other hashes of what a recipe asks for, so no question would match. */
  app_noes: "never",
  passes: "never",
  secrets: "never",
  offline_drops: "never",
  site_drops: "never",
  deliveries: "never",
  command_receipts: "never",
  client_connections: "never",

  oauth_connections: "never",
  oauth_auth_requests: "never",
  past_requests: "never",
  request_history: "never",
  request_audiences: "never",
  request_prompts: "never",
  sharing_receipts: "never",
  request_operation_refs: "never",
  request_answers: "never",
  request_receipts: "never",
  request_rows: "never",
  request_parents: "never",
  auth_sessions: "never",
  auth_signouts: "never",
  verification_keys: "never",
  verification_challenges: "never",
  verification_proofs: "never",
  signed_check_receipts: "never",
} as const satisfies Record<
  | TableName
  | (typeof IDENTITY_TABLES)[number]
  | (typeof PRIVATE_IDENTITY_TABLES)[number]
  | "member_generations",
  Fate | ByKind
>;

/** The tables of kitshn 2 that kitshn still reads where it was updated in place. A new installation has neither. */
export const OLD_TABLE_FATES = {
  library: "moves",
  library_addresses: "moves",
} as const satisfies Record<string, Fate>;

/** Other tables that an older copy can hold. Nothing reads them any more, so they do not come back. */
export const LEFT_TABLES: readonly string[] = ["tunnel_objects", "worker_storage", "gateway_routes"];

/** The keys of `meta` that only kitshn 2 had. They stay where it was updated in place, and nothing reads them. */
const LEFT_META =
  "schema_version v3_imported_from_v2 v3_native_upgrade_v1 access_warnings actors-undo-floor address-handover:* " +
  "agents-migrated alarm_planned_for alarm_planned_version alarm_retry_at alarm_steps approver_policies " +
  "approvers_failed backup_at backups_deleting:* bic_applied daemon_rollout daemon_rollout_seen_version daily_at " +
  "github_app_bot github_default_way import_at import_finish import_status launcher_failed launcher_policy " +
  "limits_check_at login_check login_error login_failed login_held login_policies passes_on paused paused_at paused_by " +
  "progress:* push_test_at r2_bucket redirects_done redirects_map redirects_retry_at redirects_wait " +
  "repo_ids_backfilled restore_undo sign_out_running tunnel-restart:* uptime_run";

/** The keys of `meta`. `*` stands for the id at the end of a key. */
export const META_FATES = {
  pause_mode: "moves",
  "notify_mutes:*": "moves",
  "notify_quiet_hours:*": "moves",
  notify_quiet: "never",
  /** "Sign out everybody" also holds after a return: an older login must not work again. */
  signed_out_at: "moves",
  /** Only an "off": an owner wants no app here. */
  oauth_apps: "moves",
  /** What a person said last: a "no" keeps kitshn from turning combined approvals on by itself. */
  "identity-stays-off": "moves",
  recovery_key_seen: "moves",
  /** So a share that somebody removed does not come back with a copy. */
  default_shares: "moves",
  /**
   * It opens nothing: it only makes the ID of each visitor (`access/signed-in`). Without it, whoever comes back gets
   * another ID, so every block ends and nobody finds their own rows again.
   */
  site_visitor_key: "moves",
  /** Which computer a machine is. Without it, each machine would count as replaced and its apps as missing. */
  "daemon-installation:*": "moves",
  /** The folder of the copies on a machine, and which machine that is: it comes back under its own card. */
  installation_id: "moves",
  copies_machine: "moves",
  /** How long an owner wants to keep History. */
  history_kept: "moves",
  /** A machine keeps the data of a deleted app, so its ID never comes again, also after a return. */
  apps_deleted: "moves",
  /** A daemon refuses rules that are older than its own, so the count goes on (kernel/copy.ts). */
  "machine-policy:*": "moves",
  /** What an owner said about the plan of the account. */
  cloudflare_plan: "account",
  /** With the zone ids of the account. The names stay as Zone Cards. */
  publishing_zones: "account",

  v3_schema_version: "again",
  v3_additions: "again",
  "lan-marked": "never",
  graph_revision: "again",
  graph_snapshot: "again",
  policy_epoch: "again",
  stores_revision: "again",
  store_revisions: "again",
  alarm_settings: "again",
  history_retention_due: "again",
  asks_pruned_to: "again",
  operation_usage: "again",
  usage_state: "again",
  outdated_calls: "again",
  access_seats: "again",
  sign_out_left: "again",
  token_waits: "again",
  bucket_measured_at: "again",
  github_webhook: "again",
  github_webhook_heard: "again",
  backup_bucket_bytes: "again",
  backup_bucket_parts: "again",
  storage_check: "again",
  machine_last_reports: "again",
  machine_offline_since: "again",
  "machine-path-audiences": "again",
  "machine-access-observation": "again",
  copies_machine_seen: "again",
  "daemon-boot:*": "again",
  "daemon-update:*": "again",
  pages_dirty: "again",
  pages_known: "again",
  page_owners: "again",
  page_rebuild: "again",
  v3_cf_access_apps: "again",
  v3_cf_fresh_passkey: "again",
  v3_cf_enrollment: "again",
  v3_cf_admin: "again",
  v3_cf_waits: "again",
  v3_cf_apps: "again",

  /** The keys that kitshn made for itself. */
  ask_binding_seed: "never",
  push_vapid_jwk: "never",
  "site-hook-client:*": "never",
  /** Turning identity on checks the live passkey login, so an owner does it again. */
  "identity-switch": "never",
  "identity-off-asked": "never",
  /** The logins of here, and the account of here. */
  "passkey-trust": "never",
  "identity-move": "never",
  "identity-move-bookmark": "never",
  "identity-moved": "never",
  "identity-projection-drain": "never",
  "identity-sharing-sync": "never",
  infrastructure_change: "never",
  storage_probe: "never",
  "event_rows:*": "never",
  installation_copy: "never",
  /** What came back into this database, and which requests of the installer ended. */
  returned_copy: "never",
  copy_requests: "never",
} as const satisfies Record<string, Fate>;

/** The kinds of `plugin_kv`. */
export const KV_FATES = {
  "deploy-recipe": "moves",
  "deploy-recipe-card": "moves",
  "plugin-state": "moves",
  "plugin-state-shared": "moves",
  /** What runs where: no machine tells it again before it connects. */
  "deploy-place": "moves",
  // Of the apps without Docker, before 3.0. Nothing reads these three.
  "service-place": "moves",
  "service-stopped": "moves",
  "service-unconfirmed": "moves",
  "missing-app": "moves",
  "deploy-env-fp": "moves",
  "deploy-says": "moves",
  "daemon-exposures": "moves",
  "deleted-sites": "moves",
  "machine-site-ids": "moves",
  /** Whom an owner blocked on which Site. The IDs hold because their key moves too. */
  "site-block": "moves",
  /** The agents of machines that somebody deleted (`isRemovedAgent`). Such a one gets the access of its group no more. */
  "removed-agent": "moves",
  "cf-kv": "account",
  /** Until when Cloudflare keeps the data of a Site that moved to a machine. Another account has none. */
  "moved-sites": "account",
  "carried-ingress": "account",
  /** Credentials of lost computers that Cloudflare must still end. */
  "join-orphan": "account",
  "join-retired": "account",
  "card-health": "again",
  "card-issue": "again",
  site_meta: "again",
  "site-prune": "again",
  /** Files that a safety copy in the bucket of this kitshn needs. */
  "site-kept": "never",
  join: "never",
  "device-invites": "never",
  push: "never",
  /** Until 28 December 2026. A kitshn from before it can still hold one row. */
  "issue-push-cooldown": "never",
  "address-takeover": "never",
  /** It names a moment of the one database of an app. */
  "site-go-back": "never",
  /** What a login has open outside of kitshn. Each ends by itself. */
  opened: "never",
  /** The names of apps for History, which moves too. */
  "app-name": "moves",
  /** The workflow runs that somebody allowed. Each ends by itself. */
  github: "never",
} as const satisfies Record<string, Fate>;

type Keys<K> = K extends `${infer Prefix}*` ? `${Prefix}${string}` : K;
export type MetaKey = Keys<keyof typeof META_FATES>;
export type KvKind = keyof typeof KV_FATES;

const ALL_META: Readonly<Record<string, Fate>> = {
  ...Object.fromEntries(LEFT_META.split(" ").map((key) => [key, "never"] as const)),
  ...META_FATES,
};
const own = (fates: Readonly<Record<string, Fate>>, key: string) =>
  Object.hasOwn(fates, key) ? fates[key]! : null;
/** null: an entry that this kitshn does not know. */
export const fateOfMeta = (key: string): Fate | null =>
  own(ALL_META, key) ?? own(ALL_META, key.slice(0, key.indexOf(":") + 1) + "*");
export const fateOfKind = (kind: string): Fate | null => own(KV_FATES, kind);

export const isCopied = (fate: Fate | null) => fate === "moves" || fate === "account";
