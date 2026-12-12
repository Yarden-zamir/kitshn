// The Releases view: one row per app card with the release that runs, the last deploy and whether it needs attention.
// The release comes from `card.body.deploy` and the drift from `card.body.configDrift` (rooms/deployments.ts), which
// the Worker writes once the machine reports them. The deploy Jobs and Asks come from the History feed (`deploys`).
import {
  ACTIVE_JOB_STATES,
  workloadDriver,
  type Card,
  type CardConfigDrift,
  type CardDeployState,
  type CardHealth,
  type CardId,
  type Graph,
  type JobState,
  type WorkloadDriver,
} from "@kitshn/core/client";
import {
  FAILED_JOB_STATES,
  inCategory,
  type HistoryAskItem,
  type HistoryItem,
  type HistoryJobItem,
} from "@kitshn/core/history";
import type { TagTone } from "../primitives/Tag.tsx";
import { configDriftOf, deployStateOf } from "../rooms/deployments.ts";
import { cardFace } from "../rooms/face.ts";
import { healthOf } from "../rooms/health.ts";

/** The drivers that run an app that kitshn deploys. A static site publishes files, which Activity lists. */
const APP_DRIVERS: ReadonlySet<WorkloadDriver> = new Set(["compose", "cf-worker", "service"]);

export const DRIVER_LABEL: Readonly<Record<WorkloadDriver, string>> = {
  compose: "Compose",
  "cf-worker": "Worker",
  service: "Service",
  site: "Site",
  "local-port": "Local port",
  port: "Port",
};

export interface ReleaseRow {
  readonly card: Card;
  readonly driver: WorkloadDriver | null;
  /** The release that runs, as the machine reported it; null when no deploy from #384 on reached the card. */
  readonly deploy: CardDeployState | null;
  readonly drift: CardConfigDrift | null;
  readonly health: CardHealth | undefined;
  /** The newest deploy, rollback, restart or teardown Job of the card in the loaded feed. */
  readonly lastJob: HistoryJobItem | null;
  /** A deploy Ask of the card that still waits for an answer. */
  readonly waiting: HistoryAskItem | null;
  /** Every deploy entry of the card in the loaded feed, newest first. */
  readonly entries: readonly HistoryItem[];
}

const driverOf = (card: Card): WorkloadDriver | null => {
  try {
    return workloadDriver(card);
  } catch {
    return null;
  }
};

/**
 * The rows of the Releases view: every app card, and any other card with a release or a deploy entry. Rows that need
 * attention come first (a deploy that runs, waits, failed, or a drift), then the newest release.
 */
export function releaseRows(
  graph: Graph,
  feed: readonly HistoryItem[],
  cardHealth: Readonly<Record<string, CardHealth>>,
): ReleaseRow[] {
  const entries = new Map<CardId, HistoryItem[]>();
  for (const item of feed) {
    if (item.cardId === null || !inCategory(item, "deploys")) continue;
    const id = item.cardId as CardId;
    entries.set(id, [...(entries.get(id) ?? []), item]);
  }
  const rows: ReleaseRow[] = [];
  for (const card of graph.cards.values()) {
    const driver = driverOf(card);
    const deploy = deployStateOf(card);
    const own = (entries.get(card.id) ?? []).toSorted((a, b) => b.at - a.at);
    if (!(driver !== null && APP_DRIVERS.has(driver)) && deploy === null && own.length === 0) continue;
    rows.push({
      card,
      driver,
      deploy,
      drift: configDriftOf(card),
      health: healthOf(cardHealth, card.id),
      lastJob: own.find((item): item is HistoryJobItem => item.kind === "job") ?? null,
      waiting:
        own.find((item): item is HistoryAskItem => item.kind === "ask" && item.state === "pending") ?? null,
      entries: own,
    });
  }
  return rows.sort(
    (a, b) =>
      STANDING_ORDER[releaseStanding(a).kind] - STANDING_ORDER[releaseStanding(b).kind] ||
      (b.deploy?.at ?? 0) - (a.deploy?.at ?? 0) ||
      cardFace(a.card).title.localeCompare(cardFace(b.card).title),
  );
}

export type StandingKind = "deploying" | "waiting" | "failed" | "drift" | "active" | "none";
const STANDING_ORDER: Record<StandingKind, number> = {
  failed: 0,
  waiting: 1,
  deploying: 2,
  drift: 3,
  active: 4,
  none: 5,
};

export interface Standing {
  readonly kind: StandingKind;
  readonly tone: TagTone;
  /** The tag text. */
  readonly label: string;
  /** One sentence on what runs now, true to what kitshn knows. */
  readonly text: string;
}

const ACTIVE_STATES: ReadonlySet<JobState> = new Set(ACTIVE_JOB_STATES);

/**
 * Where the app of a row stands. A failed deploy never claims the new release runs: the machine keeps the release it
 * reported last, and with no report the view says it does not know.
 */
export function releaseStanding(row: ReleaseRow, viewer?: string): Standing {
  const job = row.lastJob?.job;
  const running =
    row.deploy === null
      ? "kitshn has no release record for it."
      : `Release ${row.deploy.activeRelease} runs.`;
  if (job !== undefined && ACTIVE_STATES.has(job.state))
    return {
      kind: "deploying",
      tone: "info",
      label: `${job.kind} · ${job.state}`,
      text: `A ${job.kind} runs now. ${running}`,
    };
  if (row.waiting !== null)
    return {
      kind: "waiting",
      tone: "warning",
      label: "Waits for approval",
      text: `A ${row.waiting.op} waits for ${row.waiting.approverId === viewer ? "your" : `${row.waiting.approverName}'s`} answer. ${running}`,
    };
  if (job !== undefined && FAILED_JOB_STATES.has(job.state)) {
    const kept =
      row.deploy === null
        ? "kitshn has no release record, so what runs is unknown."
        : `Release ${row.deploy.activeRelease} still runs.`;
    return {
      kind: "failed",
      tone: job.state === "lost" ? "warning" : "coral",
      label: `${job.kind} ${job.state}`,
      text: `The last ${job.kind} ${job.state === "lost" ? "lost its machine" : "failed"}. ${kept}`,
    };
  }
  if (row.drift !== null)
    return {
      kind: "drift",
      tone: "warning",
      label: "Out of date",
      text: `Store values changed after the deploy. ${running}`,
    };
  if (row.deploy !== null) return { kind: "active", tone: "green", label: "Active", text: running };
  return { kind: "none", tone: "stone", label: "No release", text: running };
}
