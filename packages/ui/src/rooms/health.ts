// How the map shows the health of a Compose card (`cardHealth` of `/api/state`, kept live by `card.health`).
import type { CardHealth, CardProblem } from "@kitshn/core/client";

export interface HealthBadge {
  /** The badge text of a tile of 2 or more cells. */
  readonly label: string;
  /** The badge text of a 1×1 tile. */
  readonly short: string;
  readonly tone: "coral" | "warning";
  /** One short sentence for the tooltip. */
  readonly text: string;
}

/**
 * The badge of each problem. `stopped` has none: the status LED of the card already shows a stopped app in coral, and a
 * second mark for the same meaning would repeat it.
 */
export const HEALTH_BADGES: Readonly<Record<CardProblem, HealthBadge | null>> = {
  "oom-killed": {
    label: "OOMKilled",
    short: "OOM",
    tone: "coral",
    text: "Out of memory: the kernel killed a container of this app.",
  },
  "crash-loop": {
    label: "CrashLoop",
    short: "LOOP",
    tone: "coral",
    text: "Crash loop: a container keeps failing and starting again.",
  },
  unhealthy: {
    label: "Unhealthy",
    short: "HC",
    tone: "warning",
    text: "Unhealthy: a container fails its health check.",
  },
  restarting: {
    label: "Restarting",
    short: "RST",
    tone: "warning",
    text: "Restarting: a container is starting again.",
  },
  stopped: null,
};

/** The spoken name of a problem, such as `OOMKilled in web`, for the accessible name of a tile. */
export const healthText = (health: CardHealth): string => {
  const badge = HEALTH_BADGES[health.state];
  const name = badge?.label ?? "Stopped";
  return health.service === null ? name : `${name} in ${health.service}`;
};
