// Which apps are live, and what is off about each. The card says which release its machine reported last, and
// `/api/state` says how far a Site got; the deploy entries of History add the attempts and the Asks. It never says that
// a release runs that no machine reported.
import {
  ACTIVE_JOB_STATES,
  workloadDriver,
  type Card,
  type CardDeployState,
  type CardHealth,
  type CardProblem,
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
import type { KernelState, SiteReleaseStatus } from "../lib/state.ts";
import type { TagTone } from "../primitives/Tag.tsx";
import { configDriftOf, deployStateOf } from "../rooms/deployments.ts";
import { cardFace } from "../rooms/face.ts";
import { healthOf } from "../rooms/health.ts";
import {
  HIDDEN_PLACE,
  NOT_HERE,
  howToReturn,
  placementWarning,
  type PlacementRecords,
} from "../rooms/placement.ts";
import { APP_DOWN, APP_TEXT } from "./health.ts";

const APP_DRIVERS: ReadonlySet<WorkloadDriver | null> = new Set(["compose", "cf-worker", "service"]);
const isApp = (card: Card) => {
  try {
    return APP_DRIVERS.has(workloadDriver(card));
  } catch {
    return false;
  }
};

export interface LiveApp {
  readonly card: Card;
  readonly site: SiteReleaseStatus | null;
  /** The release that runs, as the machine reported it; null when no report reached the card. */
  readonly deploy: CardDeployState | null;
  /** A deploy Ask of the card that still waits for an answer. */
  readonly waiting: HistoryAskItem | null;
  /** What is off; null when the app is live and nothing waits. */
  readonly off: Off | null;
  /** The machine says that nobody reaches it. */
  readonly down: boolean;
}

interface Off {
  readonly tone: TagTone;
  /** The pill. */
  readonly label: string;
  /** What it means, in the details. */
  readonly text: string;
}

const ACTIVE_STATES: ReadonlySet<JobState> = new Set(ACTIVE_JOB_STATES);

const SITE_OFF: Readonly<Record<SiteReleaseState, Off | null>> = {
  staging: { tone: "info", label: "Uploading", text: "Not all files have arrived." },
  activating: { tone: "info", label: "Switching", text: "The switch to the new files is not confirmed." },
  routing: {
    tone: "warning",
    label: "Address not checked",
    text: "The new files are in place. Which version people reach is not confirmed.",
  },
  cleanup: {
    tone: "warning",
    label: "Cleanup left",
    text: "People reach the new version. The old one is not removed yet.",
  },
  confirmed: null,
};

const SICK: Readonly<Record<CardProblem, string>> = {
  "oom-killed": "Out of memory",
  "crash-loop": "Keeps crashing",
  stopped: "Stopped",
  unhealthy: "Fails its check",
  restarting: "Starting again",
};

/** Route verification and cleanup can resume without the original manifest. */
export function siteRecoveryCommand(cardId: CardId, site: SiteReleaseStatus) {
  if (site.state !== "routing" && site.state !== "cleanup") return null;
  const ref = JSON.stringify({ cardId, revision: site.revision }).replaceAll("'", "\\u0027");
  return "kitshn op release.activate '" + ref + "'";
}

function offOf(
  card: Card,
  site: SiteReleaseStatus | null,
  health: CardHealth | undefined,
  placement: ReturnType<typeof placementWarning>,
  job: HistoryJobItem["job"] | undefined,
  waiting: HistoryAskItem | null,
): Off | null {
  if (site !== null && site.state !== "confirmed") return SITE_OFF[site.state];
  // Coral is for an app that nobody reaches, as under "Fix now" in Health.
  if (health !== undefined)
    return {
      tone: APP_DOWN.includes(health.state) ? "coral" : "warning",
      label: SICK[health.state],
      text: APP_TEXT[health.state],
    };
  if (site === null && job !== undefined && ACTIVE_STATES.has(job.state))
    return { tone: "info", label: "Deploying", text: "Until it ends, people reach the version before." };
  if (waiting !== null)
    return { tone: "warning", label: "Waits for approval", text: "A new version waits for an answer." };
  if (placement === NOT_HERE) return { tone: "warning", label: placement, text: howToReturn(card) };
  if (site === null && job !== undefined && FAILED_JOB_STATES.has(job.state))
    return job.state === "lost"
      ? {
          tone: "warning",
          label: "Last deploy unknown",
          text: "The machine lost the deploy. Check which version people reach before you try again.",
        }
      : {
          tone: "warning",
          label: "Last deploy failed",
          text: "Check the app and its logs, and fix the cause before you try again.",
        };
  if (placement !== null)
    return {
      tone: "warning",
      label: placement,
      text: "Check where the app runs before you change its place.",
    };
  if (configDriftOf(card) !== null)
    return {
      tone: "warning",
      label: "Out of date",
      text: "Values that it reads changed after the deploy. Deploy it again to use them.",
    };
  return null;
}

/** Every app, and any other card with a release or a deploy entry in `feed`: what is off comes first, then the newest release. */
export function liveApps(
  graph: Graph,
  feed: readonly HistoryItem[],
  cardHealth: Readonly<Record<string, CardHealth>>,
  siteReleases: KernelState["siteReleases"] = {},
  placements?: PlacementRecords,
): LiveApp[] {
  const entries = Map.groupBy(
    feed.filter((item) => inCategory(item, "deploys")).toSorted((a, b) => b.at - a.at),
    (item) => item.cardId,
  );
  const apps = [...graph.cards.values()].flatMap((card): LiveApp[] => {
    const site = Object.hasOwn(siteReleases, card.id) ? siteReleases[card.id]! : null;
    const deploy = deployStateOf(card);
    const own = entries.get(card.id) ?? [];
    if (site === null && deploy === null && own.length === 0 && !isApp(card)) return [];
    const job = own.find((item): item is HistoryJobItem => item.kind === "job")?.job;
    if (site === null && job?.kind === "teardown" && job.state === "succeeded") return [];
    const waiting =
      own.find((item): item is HistoryAskItem => item.kind === "ask" && item.state === "pending") ?? null;
    const found = placementWarning(card, placements);
    const placement = found === HIDDEN_PLACE ? null : found;
    const health = healthOf(cardHealth, card.id);
    const off = offOf(card, site, health, placement, job, waiting);
    const down = health !== undefined && APP_DOWN.includes(health.state);
    return [{ card, site, deploy, waiting, off, down }];
  });
  // Coral, warning, running, live, then the ones that nothing reported.
  const rank = ({ off, site, deploy }: LiveApp) =>
    off === null
      ? site === null && deploy === null
        ? 4
        : 3
      : off.tone === "coral"
        ? 0
        : off.tone === "warning"
          ? 1
          : 2;
  return apps.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (b.deploy?.at ?? 0) - (a.deploy?.at ?? 0) ||
      cardFace(a.card).title.localeCompare(cardFace(b.card).title),
  );
}
