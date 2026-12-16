// The health of a Compose card and the shapes of machine metrics (docs/v3/architecture.md section 4). Pure, so the
// daemon, the Worker and the UI share one list of states and one ranking.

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

/**
 * The live state of a joined machine that a map tab hears through `place.status` while its daemon is connected: the
 * daemon version and OS, the plugins it runs, and whether the installed SSH CA file matches kitshn’s. `sshReady`
 * is null when the daemon tells nothing of SSH (an older daemon). Not part of `/api/state`.
 */
export interface PlaceLive {
  readonly connection?: import("./connectivity.ts").MachineConnection;
  readonly version: string;
  readonly os: string;
  readonly plugins: readonly string[];
  readonly sshReady: boolean | null;
}
