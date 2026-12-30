// The health of a Compose card and the shapes of machine metrics (docs/v3/architecture.md section 4). Pure, so the
// daemon, the Worker and the UI share one list of states and one ranking.

import type { MachineDocker, PlaceMeshMode } from "./card.ts";

/** Every health of a Compose card, worst first. The daemon reports the worst state of any of its containers. */
export const CARD_HEALTH_STATES = [
  "oom-killed",
  "crash-loop",
  "unhealthy",
  "restarting",
  "stopped",
  "healthy",
] as const;
export type CardHealthState = (typeof CARD_HEALTH_STATES)[number];
/** A state that the map shows as a badge. `healthy` is the absence of a record, so it never travels. */
export type CardProblem = Exclude<CardHealthState, "healthy">;
export const CARD_PROBLEMS = CARD_HEALTH_STATES.filter((state): state is CardProblem => state !== "healthy");

/** Lower is worse. */
export const healthRank = (state: CardHealthState) => CARD_HEALTH_STATES.indexOf(state);

/**
 * The problem of a Compose card. `since`: when the daemon first saw this state. `service`: the Compose service whose
 * container is in it. `restarts`: its restart count. `exitCode`: its last exit code, or null while it runs.
 */
export interface CardHealth {
  readonly state: CardProblem;
  readonly since: number;
  readonly service: string | null;
  readonly restarts: number;
  readonly exitCode: number | null;
}

/** Severity of a Health issue or a plugin-reported `card-issue`. */
export const ISSUE_SEVERITIES = ["critical", "warning"] as const;
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];

/**
 * What a problem of a Cloudflare object does to people, set by the reconciler, worst first. `exposed`: more people get
 * in than the map says. `down`: a page does not answer. `unknown`: kitshn did not check. `stale`: the last working
 * state is still in place.
 */
export const PROBLEM_EFFECTS = ["exposed", "down", "unknown", "stale"] as const;
export type ProblemEffect = (typeof PROBLEM_EFFECTS)[number];
/** The effect of a failure that an older kitshn stored without one. An unknown effect on access counts as exposed. */
export const unknownEffect = (kind: string): ProblemEffect =>
  kind.includes("access") ? "exposed" : "unknown";

/** Built-in Health issue kinds, shared across core, Worker (`notify_mutes`), daemon and Health UI. */
export const BUILT_IN_ISSUE_KINDS = [
  "machine_offline",
  "machine_session",
  "machine_ssh",
  "machine_unguarded",
  "machine_disk",
  "machine_marker",
  "app_health",
  "app_drift",
  "app_missing",
  "env_blocked",
  "key_expired",
  "key_expiring",
  "wire_expiring",
  "action_failing",
  "job_failed",
  "pr_waiting",
  "pause_active",
  "plugin_unregistered",
  "mixed_host_loopback",
  "server_mesh_unchecked",
  "proxy_backend_bypass",
  "public_proxy_spend",
  "wire_public",
  "visitors_ask",
  "cloudflare_problem",
  "runtime_unconfigured",
  "reconcile_off",
  "github_webhook",
  "files_missed",
  "copies_failing",
  "copies_machine",
  "return_left",
  "update_waits",
  "tunnel_single",
  "tunnel_large",
  "site_closed",
  "edge_plugin_off",
  "daemon_legacy",
  "client_old",
  "approvals_wait",
  "passkey_login",
  "passkey_only",
  "share_counts",
  "usage_quota",
  "usage_anomaly",
] as const;

/** Any built-in kind or a namespaced plugin kind (`<plugin>.<kind>`). */
export const ISSUE_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,39}(?:\.[a-z][a-z0-9_-]{0,39})?$/;
export const CARD_ISSUE_MAX_PER_CARD = 8;
export const CARD_ISSUE_DETAIL_MAX = 200;
/** What a plugin says that somebody can do: this many steps of this length, and one command. */
export const CARD_ISSUE_STEPS_MAX = 3;
export const CARD_ISSUE_STEP_MAX = 160;
export const CARD_ISSUE_COMMAND_MAX = 200;
/** The advice of all issues of one card together, as UTF-8 JSON. The longest single advice in any script fits. */
export const CARD_ISSUE_ADVICE_BYTES = 2048;

/**
 * The advice of a plugin for its own problem. It is the text of a stranger: kitshn shows it with the name of the plugin,
 * never as its own, and never runs the command.
 */
export interface CardIssueAdvice {
  readonly steps: readonly string[];
  readonly command?: string | null;
}

/**
 * One active issue reported for a card by a built-in manager or external plugin (`card-issue` / `card-issue-sync`),
 * stored in `plugin_kv` under kind `card-issue`.
 */
export interface CardIssue {
  readonly kind: string;
  readonly severity: IssueSeverity;
  /** Tells several problems of one kind apart. */
  readonly slotId?: string | null;
  readonly since: number;
  readonly expiresAt?: number | null;
  readonly detail?: string | null;
  /** Only of a plugin. What a machine reports about itself has the advice of kitshn. */
  readonly advice?: CardIssueAdvice | null;
}

/** Build a viewer mute key for Health ignoring: global (`<kind>`) or per-card (`<kind>@<cardId>`). */
export const issueMuteKey = (kind: string, cardId?: string | null): string =>
  cardId ? `${kind}@${cardId}` : kind;

/** Parse a stored mute key into `{ kind, cardId }`, or null for malformed input. */
export function parseIssueMuteKey(
  key: string,
): { readonly kind: string; readonly cardId: string | null } | null {
  const at = key.indexOf("@");
  if (at < 0) return ISSUE_KIND_PATTERN.test(key) ? { kind: key, cardId: null } : null;
  if (key.indexOf("@", at + 1) >= 0) return null;
  const kind = key.slice(0, at);
  const cardId = key.slice(at + 1);
  if (!ISSUE_KIND_PATTERN.test(kind) || cardId.length < 1 || cardId.length > 160 || /\s/.test(cardId))
    return null;
  return { kind, cardId };
}

/** True when a viewer mute map suppresses `(kind, cardId)` globally or for that specific card at `now`. */
export function isIssueMuted(
  mutes: Readonly<Record<string, number | "forever" | undefined>>,
  kind: string,
  cardId: string | null,
  now: number,
): boolean {
  const active = (until: number | "forever" | undefined) =>
    until === "forever" || (typeof until === "number" && until > now);
  if (active(mutes[kind])) return true;
  if (cardId !== null && active(mutes[issueMuteKey(kind, cardId)])) return true;
  return false;
}

/** Whether Linux `/proc/net/tcp[6]` peer-UID checking is enforced on a machine's loopback mesh (`K-701`). */
export const UID_CHECK_MODES = ["enforced", "unsupported", "off"] as const;
export type UidCheckMode = (typeof UID_CHECK_MODES)[number];

/** The windows of `compose.stats` and `place.stats`. */
export const STATS_WINDOWS = { "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000 } as const;
export type StatsWindow = keyof typeof STATS_WINDOWS;
export const STATS_WINDOW_NAMES = Object.keys(STATS_WINDOWS) as StatsWindow[];
export const STATS_DEFAULT_WINDOW: StatsWindow = "6h";
export const STATS_MIN_POINTS = 10;
export const STATS_MAX_POINTS = 360;
export const STATS_DEFAULT_POINTS = 120;

/** How the daemon enforces the shared cap of the previews of one app (K-906). */
export const PREVIEW_LIMIT_MODES = ["systemd", "cgroupfs", "compose-divided"] as const;
export type PreviewLimitMode = (typeof PREVIEW_LIMIT_MODES)[number];

/** What a machine says about the build cache of its Docker. */
export interface BuildCacheReport {
  readonly docker: MachineDocker;
  /** Its Docker has no option for a size, so kitshn removes nothing. */
  readonly old?: boolean;
  /** The last clean-up: when, and how many bytes went. Null: it failed, and the log of the daemon says why. */
  readonly last?: { readonly at: number; readonly freed: number | null };
}

/**
 * The live state of a joined machine that a map tab reads from `/api/state` (`liveMachines`) and hears through
 * `place.status` while its daemon is connected: the daemon version and OS, the plugins it runs, whether the installed
 * SSH CA file matches kitshn’s, and the effective containment states (protocol 4.6+).
 */
export interface PlaceLive {
  readonly connection?: import("./connectivity.ts").MachineConnection;
  readonly version: string;
  readonly os: string;
  readonly plugins: readonly string[];
  readonly sshReady: boolean | null;
  /** What its SSH server needs before kitshn can log in there again. */
  readonly sshAgain?: import("./ssh-install.ts").SshAgain;
  /** What its SSH server needs before kitshn can log in there for the first time. */
  readonly sshFirst?: import("./ssh-install.ts").SshAgain;
  readonly protocol?: string;
  readonly mesh?: PlaceMeshMode;
  readonly uidCheck?: UidCheckMode;
  readonly composeGuard?: boolean;
  /** Missing: an older daemon, or one that did not look yet. */
  readonly buildCache?: BuildCacheReport;
}
