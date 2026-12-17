// Site records come from /api/state, independent of the last reported workload. The deploy feed adds Jobs and Asks.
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
  type SiteReleaseState,
  type WorkloadDriver,
} from "@kitshn/core/client";
import {
  FAILED_JOB_STATES,
  inCategory,
  type HistoryAskItem,
  type HistoryItem,
  type HistoryJobItem,
} from "@kitshn/core/history";
import type { KernelState, SiteReleaseStatus } from "../lib/kernel.ts";
import type { TagTone } from "../primitives/Tag.tsx";
import { configDriftOf, deployStateOf } from "../rooms/deployments.ts";
import { cardFace } from "../rooms/face.ts";
import { placementWarning, type PlacementRecords } from "../rooms/placement.ts";
import { healthOf } from "../rooms/health.ts";

/** A Site joins the list through its release record, even before its workload changes driver. */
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
  readonly site: SiteReleaseStatus | null;
  readonly warning: ReturnType<typeof placementWarning>;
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
  siteReleases: KernelState["siteReleases"] = {},
  placements?: PlacementRecords,
): ReleaseRow[] {
  const entries = new Map<CardId, HistoryItem[]>();
  for (const item of feed) {
    if (item.cardId === null || !inCategory(item, "deploys")) continue;
    const id = item.cardId as CardId;
    entries.set(id, [...(entries.get(id) ?? []), item]);
  }
  const rows: ReleaseRow[] = [];
  for (const card of graph.cards.values()) {
    const site = Object.hasOwn(siteReleases, card.id) ? siteReleases[card.id]! : null;
    const driver = site ? "site" : driverOf(card);
    const deploy = deployStateOf(card);
    const own = (entries.get(card.id) ?? []).toSorted((a, b) => b.at - a.at);
    if (!site && !(driver !== null && APP_DRIVERS.has(driver)) && deploy === null && own.length === 0)
      continue;
    rows.push({
      card,
      warning: placementWarning(card, placements),
      driver,
      site,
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

type StandingKind = "deploying" | "waiting" | "failed" | "placement" | "drift" | "active" | "none";
const STANDING_ORDER: Record<StandingKind, number> = {
  failed: 0,
  waiting: 1,
  deploying: 2,
  placement: 3,
  drift: 3,
  active: 4,
  none: 5,
};

interface Standing {
  readonly kind: StandingKind;
  readonly tone: TagTone;
  /** The tag text. */
  readonly label: string;
  /** One sentence on what runs now, true to what kitshn knows. */
  readonly text: string;
}

const ACTIVE_STATES: ReadonlySet<JobState> = new Set(ACTIVE_JOB_STATES);

const SITE_STANDING: Record<SiteReleaseState, Standing> = {
  staging: {
    kind: "deploying",
    tone: "info",
    label: "Staging",
    text: "The Site awaits the complete set of files. Activation remains unconfirmed.",
  },
  activating: {
    kind: "deploying",
    tone: "info",
    label: "Activating",
    text: "kitshn started activation. The target has yet to confirm the revision.",
  },
  routing: {
    kind: "deploying",
    tone: "warning",
    label: "Routing",
    text: "kitshn recorded the revision. Traffic to this Site remains unconfirmed.",
  },
  cleanup: {
    kind: "deploying",
    tone: "warning",
    label: "Cleanup",
    text: "kitshn verified the route. Cleanup of the previous workload remains unconfirmed.",
  },
  confirmed: {
    kind: "active",
    tone: "green",
    label: "Confirmed",
    text: "kitshn confirmed the Site release.",
  },
};

/** Route verification and cleanup can resume without the original manifest. */
export function siteRecoveryCommand(cardId: CardId, site: SiteReleaseStatus) {
  if (site.state !== "routing" && site.state !== "cleanup") return null;
  const ref = JSON.stringify({ cardId, revision: site.revision }).replaceAll("'", "\\u0027");
  return "kitshn op release.activate '" + ref + "'";
}

/**
 * Where the app of a row stands. A failed deploy never claims the new release runs: the machine keeps the release it
 * reported last, and with no report the view says it does not know.
 */
export function releaseStanding(row: ReleaseRow, viewer?: string): Standing {
  if (row.site && (!row.warning || row.site.state !== "confirmed")) return SITE_STANDING[row.site.state];
  const job = row.lastJob?.job;
  const reported =
    row.deploy === null
      ? "kitshn has no release record for it."
      : `The last reported release is ${row.deploy.activeRelease}.`;
  if (job !== undefined && ACTIVE_STATES.has(job.state))
    return {
      kind: "deploying",
      tone: "info",
      label: `${job.kind} · ${job.state}`,
      text: `The ${job.kind} is ${job.state}. ${reported}`,
    };
  if (row.waiting !== null)
    return {
      kind: "waiting",
      tone: "warning",
      label: "Waits for approval",
      text: `A ${row.waiting.op} waits for ${row.waiting.approverId === viewer ? "your" : `${row.waiting.approverName}'s`} answer. ${reported}`,
    };
  if (job !== undefined && FAILED_JOB_STATES.has(job.state)) {
    const record = row.deploy === null ? "No release on record. " : "";
    return {
      kind: "failed",
      tone: job.state === "lost" ? "warning" : "coral",
      label: `${job.kind} ${job.state}`,
      text:
        record +
        (job.state === "lost"
          ? "The outcome is unknown. Check which version serves traffic before you retry."
          : "Check the app and its logs. Fix the cause before you retry."),
    };
  }
  if (row.warning)
    return {
      kind: "placement",
      tone: "warning",
      label: row.warning,
      text: "Check where the app is running before changing its place.",
    };
  if (row.drift !== null)
    return {
      kind: "drift",
      tone: "warning",
      label: "Out of date",
      text: `Store values changed after the deploy. ${reported}`,
    };
  if (row.deploy !== null) return { kind: "active", tone: "green", label: "Active", text: reported };
  return { kind: "none", tone: "stone", label: "No release", text: reported };
}
