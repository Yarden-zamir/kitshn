// How the map shows the health of a Compose card (`cardHealth` of `/api/state`, kept live by `card.health`).
import type { CardAlerts, CardHealth, CardProblem } from "@kitshn/core/client";
import type { DotState } from "../primitives/Dot.tsx";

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

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * The badge of the alerts of a card (`cardAlerts` of `/api/state`): coral when a key expired or a check (an Action that
 * starts on its own, such as the test of a key) is failing, amber when a key only expires soon.
 */
export function alertBadge(alerts: CardAlerts): HealthBadge {
  const parts = [
    ...(alerts.expired > 0 ? [plural(alerts.expired, "key expired", "keys expired")] : []),
    ...(alerts.failing > 0 ? [plural(alerts.failing, "check failing", "checks failing")] : []),
    ...(alerts.expiring > 0 ? [plural(alerts.expiring, "key expires soon", "keys expire soon")] : []),
  ];
  const text = `${parts.join(", ")}.`;
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  if (alerts.expired > 0) return { label: "Key expired", short: "KEY", tone: "coral", text: sentence };
  if (alerts.failing > 0) return { label: "Check failing", short: "FAIL", tone: "coral", text: sentence };
  return { label: "Key expiring", short: "KEY", tone: "warning", text: sentence };
}

/** The alerts of one card; undefined when it has none. Card ids are user data, so the record is read through `Object.hasOwn`. */
export const alertsOf = (
  cardAlerts: Readonly<Record<string, CardAlerts>>,
  cardId: string,
): CardAlerts | undefined => (Object.hasOwn(cardAlerts, cardId) ? cardAlerts[cardId] : undefined);

/** The spoken name of a problem, such as `OOMKilled in web`, for the accessible name of a tile. */
export const healthText = (health: CardHealth): string => {
  const badge = HEALTH_BADGES[health.state];
  const name = badge?.label ?? "Stopped";
  return health.service === null ? name : `${name} in ${health.service}`;
};

/** The health of one card. Card ids are user data (`constructor` is one), so the record is read through `Object.hasOwn`. */
export const healthOf = (
  cardHealth: Readonly<Record<string, CardHealth>>,
  cardId: string,
): CardHealth | undefined => (Object.hasOwn(cardHealth, cardId) ? cardHealth[cardId] : undefined);

/**
 * The status LED of a card once its health is known: a stopped app is stopped, an app that the kernel killed or that
 * keeps crashing is offline, and an app that fails a health check or is restarting has an unknown status. The plugin
 * status alone stays `online` while the daemon reports these problems.
 */
export const effectiveStatus = (status: DotState, health: CardHealth | undefined): DotState => {
  switch (health?.state) {
    case "stopped":
      return "stopped";
    case "oom-killed":
    case "crash-loop":
      return "offline";
    case "unhealthy":
    case "restarting":
      return "unknown";
    case undefined:
      return status;
  }
};
