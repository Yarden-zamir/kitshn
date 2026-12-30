// What the Health view and the count on its tab show: every problem that kitshn knows, under "Fix now" or "Can wait".
// The effect on people decides, never the step that failed: an app that is down, a page that does not answer, more
// access than the map says, or a limit that stops everything is "Fix now". What kitshn may still repair by itself does
// not show. Each issue has a stable `kind` (`BUILT_IN_ISSUE_KINDS` of the core, or `<plugin>.<kind>`), which the
// viewer's mutes (`notify_mutes`) ignore globally or on one card: hidden from the list, never from enforcement.
import {
  BUILT_IN_ISSUE_KINDS,
  EVERYONE_MEMBER_ID,
  ISSUE_KIND_PATTERN,
  asTarget,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  PROBLEM_EFFECTS,
  capabilityConfig,
  cardTarget,
  effectiveWires,
  externalPluginOf,
  capabilityKeys,
  isActive,
  isIssueMuted,
  isMachineCard,
  isPlaceCard,
  issueMuteKey,
  linksOf,
  largeText,
  openText,
  PROXY_CALL_OP,
  opPatternCovers,
  parseIssueMuteKey,
  roomTarget,
  secretReadOp,
  sshAgainSteps,
  storageText,
  unknownEffect,
  workloadDriver,
  type Card,
  type CardId,
  type CardProblem,
  type Graph,
  type JobView,
  type Level,
  type MemberId,
  type ReturnedCopy,
  type RoomId,
  type Target,
  type Wire,
  isRecord,
} from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import {
  STORAGE_PRICE,
  dollars,
  planRefused,
  storageCost,
  topCulprit,
  type StorageKind,
  type UsageQuotaView,
  type UsageSummary,
  OVER_FREE_LIMIT,
} from "@kitshn/core/usage";
import { getJson } from "../lib/kernel.ts";
import { plural } from "../lib/format.ts";
import { fetchWithAuthRedirect } from "../lib/op.ts";
import { copiesFailing, machineBehind } from "../panels/copies.ts";
import { leftToDo } from "../panels/returned.ts";
import type { HealthDiagnostics, InstallationRead, WaitingRun } from "../panels/source.ts";
import type { IconName } from "../primitives/Icons.tsx";
import { actionsOf } from "../rooms/actions.ts";
import { configDriftOf } from "../rooms/deployments.ts";
import { NOT_HERE, howToReturn, placementWarning } from "../rooms/placement.ts";
import { cardFace } from "../rooms/face.ts";
import { alertBadge, alertsOf, healthText } from "../rooms/health.ts";
import { cardOpGate } from "../rooms/impact.ts";
import { hasOutput } from "../rooms/jobs.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { command, type Advice } from "./advice.ts";
import { missedFilesText } from "@kitshn/core/client";
import { canUpdate, RESTART_TUNNEL, clock, runsFor, runsText } from "../rooms/waits.ts";

/** An address that a Worker outside kitshn holds, and that an owner may give to the card. */
export interface Takeover {
  readonly cardId: CardId;
  readonly host: string;
  readonly worker: string;
  /** Whether the card answers there already. Else its visitors get the Worker, or nothing. */
  readonly works: boolean;
}

/** The one button of an issue. The view gates it, and says whom to ask when the viewer may not press it. */
export type Fix =
  | { readonly kind: "card"; readonly cardId: CardId; readonly label?: string }
  | { readonly kind: "restart" | "redeploy" | "activity" | "update"; readonly cardId: CardId }
  | { readonly kind: "allow-run"; readonly cardId: CardId; readonly runId: string }
  | { readonly kind: "room"; readonly roomId: RoomId }
  | { readonly kind: "settings" | "resume" | "copies" | "return" }
  | { readonly kind: "take-over"; readonly takeover: Takeover }
  /** Says that the Cloudflare account has the free plan. */
  | { readonly kind: "free-plan" }
  /** A page of the Cloudflare dashboard. */
  | { readonly kind: "link"; readonly label: string; readonly href: string };

/** The words of each issue kind, for the Ignore menu. A plugin kind reads as itself. */
const KIND_LABEL: Readonly<Record<string, string>> = {
  machine_offline: "Machine offline",
  machine_session: "Machine Session problem",
  machine_ssh: "Machine SSH not ready",
  machine_unguarded: "Unguarded Compose machine",
  machine_disk: "Disk of a machine nearly full",
  machine_marker: "Backup or restore stopped in the middle",
  app_health: "App unhealthy",
  app_drift: "App runs with old values",
  app_missing: "App not on its new computer",
  key_expired: "Key expired",
  key_expiring: "Key expiring",
  wire_expiring: "Wire ending soon",
  action_failing: "Action failing",
  job_failed: "Command or backup failed",
  pr_waiting: "Run waiting at the preview gate",
  pause_active: "kitshn paused",
  plugin_unregistered: "Plugin not registered",
  mixed_host_loopback: "Loopback mesh shared with host tools",
  server_mesh_unchecked: "Loopback mesh without OS user check",
  proxy_backend_bypass: "Proxy backend reachable directly",
  public_proxy_spend: "Public proxy spend",
  wire_public: "Public Wire above view",
  visitors_ask: "Visitors sign in to ask",
  cloudflare_problem: "Cloudflare problem",
  runtime_unconfigured: "Integration not set up",
  reconcile_off: "Reconciliation off",
  github_webhook: "GitHub tells kitshn too little",
  files_missed: "New files start nothing",
  copies_failing: "No working copy of kitshn",
  copies_machine: "Copies on a machine out of date",
  return_left: "Left to do after a return",
  update_waits: "Update of a machine waits",
  tunnel_single: "Tunnel with one connection",
  tunnel_large: "Tunnel loses large answers",
  site_closed: "App closed while it goes back in time",
  edge_plugin_off: "Edge plugin off",
  daemon_legacy: "Old daemon",
  client_old: "Old command line",
  approvals_wait: "New approvals",
  usage_quota: "Free plan limit near",
  usage_anomaly: "Unusual usage",
};

/** A plugin kind in words: `camera.storage_low` reads `storage low (camera)`. */
const pluginKindText = (kind: string) => {
  const dot = kind.indexOf(".");
  return dot < 0 ? kind : `${kind.slice(dot + 1).replace(/[_-]+/g, " ")} (${kind.slice(0, dot)})`;
};

export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? pluginKindText(kind);

/**
 * A kind that a Health issue carries: the core registry (`BUILT_IN_ISSUE_KINDS`) or `<plugin>.<kind>`.
 * A notification kind of the same mutes (`ask`, `job`, `machine`) is none, so the ignored list leaves it out.
 */
export const isHealthKind = (kind: string): boolean =>
  (BUILT_IN_ISSUE_KINDS as readonly string[]).includes(kind) ||
  (kind.includes(".") && ISSUE_KIND_PATTERN.test(kind));

/** A raw name or message for Details, where a person can copy it: an operation, a key of Cloudflare, an exit code. */
export type Fact = readonly [label: string, value: string];

export interface Issue {
  /** Stable across reloads, for React keys and tests. */
  readonly id: string;
  /** The type of the issue, which Ignore mutes: `BUILT_IN_ISSUE_KINDS` or `<plugin>.<kind>`. */
  readonly kind: string;
  /** `now`: somebody notices it today. `later`: it can wait. */
  readonly when: "now" | "later";
  readonly icon: IconName;
  /** What it is about: the card, machine or limit. */
  readonly name: string;
  /** What happened, in words. Never an operation name, a release or a variable. */
  readonly text: string;
  readonly since: number | null;
  /** More about the cause and the way out, in Details. */
  readonly detail: string | null;
  readonly facts: readonly Fact[];
  /** What to do, for the note behind "!". null: nobody wrote it yet, and then there is no "!". */
  readonly advice: Advice | null;
  readonly cardId: CardId | null;
  /** Where the responsibility is read from: the card or Room, or null for what an owner of kitshn fixes. */
  readonly target: Target | null;
  readonly fix: Fix;
}

type Draft = Pick<Issue, "id" | "kind" | "when" | "icon" | "name" | "text" | "cardId" | "fix"> &
  Partial<Issue>;

const issue = (draft: Draft): Issue => ({
  since: null,
  detail: null,
  facts: [],
  advice: null,
  target: draft.cardId === null ? null : cardTarget(draft.cardId),
  ...draft,
});

export interface HealthInput extends Pick<
  RoomsSnapshot,
  | "pauseMode"
  | "cardHealth"
  | "cardAlerts"
  | "cardIssues"
  | "connections"
  | "liveMachines"
  | "placements"
  | "waits"
> {
  readonly graph: Graph;
  readonly now: number;
  /** For an owner only, as `usage`: null for anyone else, and until it loads. */
  readonly diagnostics: HealthDiagnostics | null;
  readonly usage?: UsageSummary | null;
  /** The copies of kitshn itself. null for anyone but an owner in person. */
  readonly copies?: InstallationRead["copies"] | null;
  /** What the GitHub App lacks for the subscriptions. null for anyone but an owner in person. */
  readonly github?: InstallationRead["github"] | null;
  /** Who still calls with an old program. null for anyone but an owner in person. */
  readonly oldPrograms?: InstallationRead["oldPrograms"] | null;
  readonly approvalsWait?: InstallationRead["approvalsWait"];
  /** What is left to do since kitshn came back from a copy, for an owner. */
  readonly returned?: ReturnedCopy | null;
  /** Failed and lost Jobs from the History feed. */
  readonly failures: readonly HistoryItem[];
  readonly waitingRuns: readonly WaitingRun[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A temporary Wire that ends within this window shows, so its holder can renew it in time. */
const ENDS_SOON_MS = DAY;
/** A daemon that restarts or updates comes back within this time, so nobody needs to hear of it. */
const RECONNECT_MS = 2 * MINUTE;
/**
 * How long something waits before it is news. A machine that somebody uses for a day waits with its update until the
 * evening. So only a wait that also took a whole night without a pause needs a person.
 */
const UPDATE_WAITS_MS = DAY;
/** A line at home drops connections often, and the tunnel opens them again within minutes. */
const TUNNEL_SINGLE_MS = HOUR;
/** Going back in time closes an app for up to half a minute, and kitshn tries again by itself for the first two. */
const SITE_CLOSED_MS = 5 * MINUTE;

const title = (graph: Graph, cardId: string) => {
  const card = graph.cards.get(cardId as CardId);
  return card === undefined ? cardId : cardFace(card).title;
};

/** `riffle`, `riffle and docs`, `riffle, docs and 3 more`. */
const names = (cards: readonly Card[]) => {
  const all = cards.map((card) => cardFace(card).title);
  if (all.length > 3) return `${all.slice(0, 2).join(", ")} and ${all.length - 2} more`;
  return all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
};

/** `45 minutes`, `3 hours`, `5 days`. */
const span = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return plural(minutes, "minute");
  return ms < 2 * DAY ? plural(Math.round(ms / HOUR), "hour") : plural(Math.round(ms / DAY), "day");
};

const again = (retryAt: number | null, now: number) =>
  retryAt === null
    ? ""
    : retryAt <= now
      ? " kitshn tries again soon."
      : ` kitshn tries again in ${span(retryAt - now)}.`;

/** The cards that run on a machine. */
const cardsOn = (graph: Graph, placeId: CardId) =>
  [...graph.cards.values()].filter((card) => card.placeId === placeId);

/** The machines that no daemon connects from now, by what this tab heard last. Not one that may only restart. */
function offlineMachines(input: HealthInput): ReadonlyMap<CardId, Card> {
  return new Map(
    [...input.graph.cards.values()].flatMap((card) => {
      if (!isPlaceCard(card) || card.id === PLACE_EDGE_ID) return [];
      const agent = input.connections?.[card.id]?.agent;
      const offline =
        agent === undefined
          ? !Object.hasOwn(input.liveMachines ?? {}, card.id) && cardFace(card).status === "offline"
          : agent === "disconnected";
      const since = input.connections?.[card.id]?.lastSeen ?? null;
      const restarts = since !== null && input.now - since < RECONNECT_MS;
      return offline && !restarts ? [[card.id, card] as const] : [];
    }),
  );
}

/** All of them in one place, so that somebody can go through them at once. */
function sshIssues({ graph, liveMachines }: HealthInput): Issue[] {
  const waiting = Object.entries(liveMachines ?? {}).flatMap(([placeId, { sshAgain }]) => {
    const machine = graph.cards.get(placeId as CardId);
    return machine && sshAgain ? [{ machine, ...sshAgainSteps(machine.id, sshAgain) }] : [];
  });
  const [first] = waiting;
  if (!first) return [];
  const one = waiting.length === 1;
  return [
    issue({
      id: "ssh-again",
      kind: "machine_ssh",
      when: "now",
      icon: "machine",
      name: names(waiting.map(({ machine }) => machine)),
      text: `SSH waits for one command${one ? "" : " on each of them"}.`,
      detail:
        "Each machine trusts an SSH key of its own. Run its first command on any computer with kitshn. If that asks for a password, run the second one in a terminal of the machine, as root or as a user with sudo. This entry goes within a minute after it.",
      facts: waiting.flatMap(({ machine, anywhere, there }): Fact[] => {
        const { title: name } = cardFace(machine);
        return anywhere === null
          ? [[`${name}, in an administrator PowerShell there`, there]]
          : [
              [name, anywhere],
              [`${name}, in a terminal there`, there],
            ];
      }),
      cardId: one ? first.machine.id : null,
      fix: { kind: "card", cardId: first.machine.id, ...(one ? {} : { label: "Show the first" }) },
    }),
  ];
}

function machineIssues(input: HealthInput, offline: ReadonlyMap<CardId, Card>): Issue[] {
  const { graph, diagnostics } = input;
  const away = [...offline.values()].flatMap((machine): Issue[] => {
    const since = input.connections?.[machine.id]?.lastSeen ?? null;
    const apps = cardsOn(graph, machine.id).filter((card) => workloadDriver(card) !== null);
    const ran = diagnostics?.plugins.machines.find((each) => each.placeId === machine.id)?.version ?? null;
    const current = diagnostics?.plugins.runtime.version ?? null;
    const old = ran !== null && current !== null && ran !== current;
    const runs = runsFor(input, machine.id).filter((each) => each.machines.includes(machine.id));
    // No entry of its own: the machine is on the list already, and this says why it matters.
    const waiting = runs.length === 0 ? null : runsText(runs);
    return [
      issue({
        id: `machine:${machine.id}`,
        kind: "machine_offline",
        when: apps.length > 0 ? "now" : "later",
        icon: "machine",
        name: cardFace(machine).title,
        text:
          apps.length > 0
            ? `Offline, so ${names(apps)} ${apps.length === 1 ? "is" : "are"} down. Turn it on.`
            : waiting !== null
              ? `Offline, and ${waiting} wait${waiting === "1 run" ? "s" : ""} for it. Turn it on.`
              : old
                ? "Asleep with an old version. It updates itself when it wakes."
                : "Offline. Nothing runs on it.",
        since,
        detail: `${apps.length > 0 && waiting !== null ? `${waiting} also wait${waiting === "1 run" ? "s" : ""} for it. ` : ""}It connects by itself once it is on.`,
        facts: ran === null ? [] : [["Version", ran]],
        advice: {
          steps: [
            "Turn it on, and check its internet connection.",
            "If it is on, run this on it. It says what is missing.",
            "If its service does not run there, start it with kitshn service restart.",
          ],
          command: command(["status"], null, { on: machine.id }),
        },
        cardId: machine.id,
        fix: { kind: "card", cardId: machine.id },
      }),
    ];
  });
  const legacy = (diagnostics?.plugins.machines ?? []).flatMap((machine): Issue[] => {
    const cardId = machine.placeId as CardId;
    if (!machine.connected || machine.protocol !== "legacy" || offline.has(cardId)) return [];
    return [
      issue({
        id: `legacy:${cardId}`,
        kind: "daemon_legacy",
        when: "later",
        icon: "machine",
        name: machine.name,
        text: "Runs an old version, so some buttons do not work on it.",
        facts: [["Version", machine.version ?? "unknown"]],
        cardId,
        fix: { kind: "card", cardId },
      }),
    ];
  });
  return [...away, ...legacy];
}

/** What waits for longer than usual, and only when a person can end it (waits.ts has the line of each card). */
function waitIssues(input: HealthInput): Issue[] {
  const { graph, now } = input;
  const long = (since: number | null | undefined, ms: number) => since != null && now - since >= ms;
  const machines = [...graph.cards.values()].flatMap((card): Issue[] => {
    const { agent, update, tunnel } = input.connections?.[card.id] ?? {};
    if (agent !== "connected" || !isMachineCard(card)) return [];
    const base = { icon: "machine", name: cardFace(card).title, cardId: card.id, when: "later" } as const;
    return [
      ...(canUpdate(update) && long(update.since, UPDATE_WAITS_MS)
        ? [
            issue({
              ...base,
              id: `update:${card.id}`,
              kind: "update_waits",
              text: `Its update waits for ${openText(update)}.`,
              since: update.since,
              detail: "It starts by itself once nothing is open there.",
              fix: { kind: "update", cardId: card.id },
            }),
          ]
        : []),
      ...(long(tunnel?.singleSince, TUNNEL_SINGLE_MS)
        ? [
            issue({
              ...base,
              id: `tunnel:${card.id}`,
              kind: "tunnel_single",
              text: "Its tunnel has 1 connection instead of 4. If that one breaks, its public pages close.",
              since: tunnel!.singleSince!,
              detail: `Run ${RESTART_TUNNEL} on it.`,
              fix: { kind: "card", cardId: card.id },
            }),
          ]
        : []),
      ...(tunnel?.large !== undefined
        ? [
            issue({
              ...base,
              id: `large:${card.id}`,
              kind: "tunnel_large",
              // While it lasts, the pages of the machine stay empty.
              when: tunnel.large.lostSince === undefined ? "later" : "now",
              // Two lines on a phone. The whole sentence is in the detail.
              text:
                tunnel.large.changedAt === undefined || tunnel.large.lostSince !== undefined
                  ? "Large answers get lost in its tunnel."
                  : `Its tunnel has another protocol since ${clock(tunnel.large.changedAt, now)}.`,
              since: tunnel.large.lostSince ?? tunnel.large.changedAt ?? null,
              detail: `${largeText(tunnel.large, (at) => clock(at, now))} The usual protocol comes back when the machine starts again or changes its network.`,
              fix: { kind: "card", cardId: card.id },
            }),
          ]
        : []),
    ];
  });
  const closed = Object.entries(input.waits?.closed ?? {}).flatMap(([id, wait]): Issue[] => {
    const card = graph.cards.get(id as CardId);
    if (card === undefined || !wait.stuck || !long(wait.since, SITE_CLOSED_MS)) return [];
    return [
      issue({
        id: `closed:${card.id}`,
        kind: "site_closed",
        when: "now",
        icon: "clock",
        name: cardFace(card).title,
        text: "Closed, because the earlier data that it goes back to does not open.",
        since: wait.since,
        detail: `kitshn tries again every minute.${wait.undo !== null ? " Undo on its card opens it with the data from before." : ""}`,
        cardId: card.id,
        fix: { kind: "card", cardId: card.id },
      }),
    ];
  });
  return [...closed, ...machines];
}

/** What a sick app does, in words. */
export const APP_TEXT: Readonly<Record<CardProblem, string>> = {
  "oom-killed": "Ran out of memory and stopped.",
  "crash-loop": "Keeps crashing.",
  stopped: "Stopped.",
  unhealthy: "Runs, but fails its health check.",
  restarting: "Starting again.",
};
/** What to do about a sick app. The command of each reads only. */
const appAdvice = (state: CardProblem, cardId: CardId): Advice => {
  const logs = command(["logs", cardId, "--tail", "100"], { level: "use", op: "compose.logs" });
  switch (state) {
    case "oom-killed":
      return {
        steps: [
          "Look how its memory grew.",
          "Raise the memory limit in its Compose file, or find what fills it.",
          "Restart it to bring it back until then.",
        ],
        command: command(["stats", cardId], { level: "view", op: "compose.stats" }),
      };
    case "crash-loop":
      return {
        steps: [
          "Read the last lines before each start. They often say why it ends.",
          "If it began with a deploy, go back to the version before on its card.",
        ],
        command: logs,
      };
    case "stopped":
      return {
        steps: ["Read its log, in case nobody stopped it on purpose.", "Restart it if it should run."],
        command: logs,
      };
    case "unhealthy":
      return {
        steps: ["Read the last lines of its log for an error.", "Restart it if the log names nothing."],
        command: logs,
      };
    case "restarting":
      return { steps: ["Give it a minute.", "Read its log if it does not stay up."], command: logs };
  }
};
export const APP_DOWN: readonly CardProblem[] = ["oom-killed", "crash-loop", "stopped"];

function appIssues(input: HealthInput, offline: ReadonlyMap<CardId, Card>): Issue[] {
  const sick = Object.entries(input.cardHealth).flatMap(([id, health]): Issue[] => {
    const card = input.graph.cards.get(id as CardId);
    // The row of an offline machine already names its apps.
    if (card === undefined || (card.placeId !== null && offline.has(card.placeId))) return [];
    return [
      issue({
        id: `app:${card.id}`,
        kind: "app_health",
        when: APP_DOWN.includes(health.state) ? "now" : "later",
        icon: "stack",
        name: cardFace(card).title,
        text: APP_TEXT[health.state],
        since: health.since,
        facts: [
          ["State", healthText(health)],
          ...(health.restarts > 0 ? [["Restarts", String(health.restarts)] as const] : []),
          ...(health.exitCode === null ? [] : [["Exit code", String(health.exitCode)] as const]),
        ],
        advice: appAdvice(health.state, card.id),
        cardId: card.id,
        fix: { kind: "restart", cardId: card.id },
      }),
    ];
  });
  const drifted = [...input.graph.cards.values()].flatMap((card): Issue[] => {
    const drift = configDriftOf(card);
    if (drift === null || (card.placeId !== null && offline.has(card.placeId))) return [];
    const stores = drift.stores.flatMap((store) => {
      const source = input.graph.cards.get(store);
      return source === undefined ? [] : [cardFace(source).title];
    });
    return [
      issue({
        id: `drift:${card.id}`,
        kind: "app_drift",
        when: "later",
        icon: "undo",
        name: cardFace(card).title,
        text: `Still runs with old ${stores.length === 0 ? "settings" : stores.map((store) => `“${store}”`).join(", ")}.`,
        since: drift.since,
        advice: {
          steps: ["Deploy it again. It then takes the new values, and builds nothing."],
          command: command(["redeploy", card.id], { level: "control", op: "deploy.redeploy" }),
        },
        cardId: card.id,
        fix: { kind: "redeploy", cardId: card.id },
      }),
    ];
  });
  const missing = [...input.graph.cards.values()].flatMap((card): Issue[] => {
    if (placementWarning(card, input.placements) !== NOT_HERE) return [];
    if (card.placeId !== null && offline.has(card.placeId)) return [];
    return [
      issue({
        id: `missing:${card.id}`,
        kind: "app_missing",
        when: "now",
        icon: "stack",
        name: cardFace(card).title,
        text: howToReturn(card),
        cardId: card.id,
        fix: { kind: workloadDriver(card) === "compose" ? "redeploy" : "card", cardId: card.id },
      }),
    ];
  });
  return [...missing, ...sick, ...drifted];
}

/** `can view it`: what a level lets somebody do. */
const CAN: Readonly<Record<Level, string>> = { view: "view", use: "use", control: "control" };

function permissionIssues(input: HealthInput): Issue[] {
  const { graph, now } = input;
  const keys = Object.entries(input.cardAlerts).flatMap(([cardId, alerts]): Issue[] => {
    const card = graph.cards.get(cardId as CardId);
    if (card === undefined) return [];
    const { expired, expiring, failing } = alerts;
    const titles = failingTitles(input, cardId);
    const base = {
      when: "later",
      name: cardFace(card).title,
      cardId: card.id,
      fix: { kind: "card", cardId: card.id },
    } as const;
    return [
      ...(expired + expiring > 0
        ? [
            issue({
              ...base,
              id: `keys:${cardId}`,
              kind: expired > 0 ? "key_expired" : "key_expiring",
              icon: "key",
              text: alertBadge({ ...alerts, failing: 0 }).text,
            }),
          ]
        : []),
      ...(failing > 0
        ? [
            issue({
              ...base,
              id: `actions:${cardId}`,
              kind: "action_failing",
              icon: "command",
              text:
                failing === 1
                  ? "An Action that runs by itself is failing."
                  : `${failing} Actions that run by themselves are failing.`,
              advice: {
                steps: [
                  `Look for the newest run that failed${titles.length === 0 ? "" : ` of ${titles.map((name) => `“${name}”`).join(", ")}`}.`,
                  "Read its output on the card, under Deploys / Jobs.",
                  "Run the Action by hand once you changed something.",
                ],
                command: command(["jobs", cardId], { level: "view", op: "jobs.list" }),
              },
            }),
          ]
        : []),
    ];
  });
  const wires = [...graph.wires.values()].flatMap((wire): Issue[] => {
    if (!isActive(wire, now)) return [];
    const cardId = wire.targetKind === "card" ? (wire.targetId as CardId) : null;
    const base = {
      name:
        cardId === null
          ? (graph.rooms.get(wire.targetId as RoomId)?.name ?? wire.targetId)
          : title(graph, cardId),
      cardId,
      target: asTarget(wire),
      fix:
        cardId === null
          ? ({ kind: "room", roomId: wire.targetId as RoomId } as const)
          : ({ kind: "card", cardId, label: "Change access" } as const),
    };
    // An owner may have made it for visitors, who could ask without a login until 27 Dec 2026.
    if (wire.who === EVERYONE_MEMBER_ID && wire.asks !== null)
      return [
        issue({
          ...base,
          id: `visitors:${wire.id}`,
          kind: "visitors_ask",
          when: "later",
          icon: "globe",
          text: `Everyone may ask to ${CAN[wire.level]} it. Visitors have to sign in for that.`,
        }),
      ];
    if (wire.who === EVERYONE_MEMBER_ID && (wire.level !== "view" || wire.targetId === KITSHN_ROOM_ID))
      return [
        issue({
          ...base,
          id: `exposed:${wire.id}`,
          kind: "wire_public",
          when: "now",
          icon: "globe",
          text: `Anyone on the internet can ${CAN[wire.level]} it.`,
        }),
      ];
    if (wire.endsAt !== null && wire.endsAt - now <= ENDS_SOON_MS)
      return [
        issue({
          ...base,
          id: `ends:${wire.id}`,
          kind: "wire_expiring",
          when: "later",
          icon: "clock",
          text: `${graph.members.get(wire.who)?.name ?? wire.who} can ${CAN[wire.level]} it for ${span(wire.endsAt - now)} more.`,
        }),
      ];
    return [];
  });
  return [...keys, ...wires];
}

/**
 * What helps when an Access application that kitshn did not make has an address. Each way names first what closes the
 * address, because without that application nothing guards it until kitshn does. `closed`: kitshn does not serve it.
 */
function guardText(
  { name, address, alone }: { readonly name: string; readonly address: string; readonly alone: boolean },
  closed: boolean,
  ofCard: boolean,
): string {
  const goes = alone ? "remove that application" : "take the address out of that application";
  const what = closed
    ? `The Access application “${name}” guards ${address}, so kitshn does not open that address.`
    : `The Access application “${name}” decides who gets in at ${address}, not the map.`;
  const helps = closed
    ? `${ofCard ? "Give the card another address. Or first" : "First"} remove the address from what serves it now. Then ${goes}. kitshn makes its own guard within an hour.`
    : ofCard
      ? `Give the card another address. To use this one again, ${goes} after that, and then give it back to the card.`
      : `To change that, ${goes}. Nothing guards the address then until kitshn does, within an hour.`;
  return `${what} kitshn did not make that one and never changes it. ${helps}`;
}

/** The failed Cloudflare objects, one issue per card with the worst effect. The Worker states each effect. */
function cloudflareIssues(input: HealthInput): Issue[] {
  const { graph, now } = input;
  const byCard = Map.groupBy(
    (input.diagnostics?.problems ?? []).filter(
      (row) => row.effect !== null && !(row.quietUntil && row.quietUntil > now),
    ),
    (row) => row.cardId ?? null,
  );
  return [...byCard].map(([cardId, rows]): Issue => {
    const effectOf = (row: (typeof rows)[number]) => row.effect ?? unknownEffect(row.kind);
    const rank = (row: (typeof rows)[number]) => PROBLEM_EFFECTS.indexOf(effectOf(row));
    // Of two equal ones, the one that an owner can settle.
    const offers = (row: (typeof rows)[number]) => (row.takeover === "offer" ? 0 : 1);
    const worst = rows.toSorted((a, b) => rank(a) - rank(b) || offers(a) - offers(b))[0]!;
    const effect = effectOf(worst);
    const { holder } = worst;
    const offered = holder != null && worst.takeover === "offer";
    const card = cardId === null ? undefined : graph.cards.get(cardId as CardId);
    const { guard } = worst;
    const text = guard
      ? guardText(guard, effect === "down", card !== undefined)
      : worst.takeover === "approved"
        ? `Takes its address over from the Worker ${holder}.`
        : {
            exposed: "More people may get in than the map says.",
            down: "Its page does not answer.",
            stale: holder
              ? `Works. kitshn does not manage its address yet, because the Worker ${holder} holds it.`
              : "Works, but its last change did not reach Cloudflare.",
            unknown: holder
              ? `The Worker ${holder} holds its address, so visitors may get that instead.`
              : "Its last change did not reach Cloudflare. Not checked whether it works.",
          }[effect];
    const since = rows.flatMap((row) => row.since ?? []);
    return issue({
      id: `cloudflare:${cardId ?? ""}`,
      kind: "cloudflare_problem",
      when: effect === "exposed" || effect === "down" ? "now" : "later",
      icon: effect === "exposed" ? "globe" : "cloud",
      name: card === undefined ? "Cloudflare" : cardFace(card).title,
      // Only an owner ends this one, so the next try is no news.
      text: text + (offered ? "" : again(worst.retryAt, now)),
      since: since.length === 0 ? null : Math.min(...since),
      facts: rows.map((row) => [`${row.kind} ${row.key}`, row.error ?? row.state]),
      cardId: card?.id ?? null,
      // Control of the card is not enough to take an address from a Worker outside kitshn.
      ...(offered ? { target: roomTarget(KITSHN_ROOM_ID) } : {}),
      fix:
        card === undefined
          ? { kind: "settings" }
          : offered
            ? {
                kind: "take-over",
                takeover: { cardId: card.id, host: worst.key, worker: holder, works: effect === "stale" },
              }
            : { kind: "card", cardId: card.id },
    });
  });
}

/**
 * The runtime flags of `plugins.list` that an install needs, with what does not work while one is off. Backups and
 * GitHub are a choice, so Settings says whether they are on.
 */
const RUNTIME_NEEDS = [
  ["cloudflareApiConfigured", "cloud", "Cloudflare", "Not connected, so no change on the map reaches it."],
  ["storesConfigured", "lock", "Secrets", "Not set up, so no card can keep a secret."],
] as const;
const CHOICES: ReadonlySet<string> = new Set(["backup", "github"]);

function integrationIssues(input: HealthInput): Issue[] {
  const settings = { cardId: null, fix: { kind: "settings" }, when: "later" } as const;
  const lockdown = input.pauseMode === "lockdown";
  const paused =
    input.pauseMode === "off"
      ? []
      : [
          issue({
            id: "pause",
            kind: "pause_active",
            when: lockdown ? "now" : "later",
            icon: "pause",
            name: "kitshn",
            text: lockdown
              ? "In lockdown: public sites are closed and nothing can change."
              : "Paused: nothing can change until you resume.",
            cardId: null,
            fix: { kind: "resume" },
          }),
        ];
  if (input.diagnostics === null) return paused;
  const { runtime, edgePlugins } = input.diagnostics.plugins;
  return [
    ...paused,
    ...RUNTIME_NEEDS.flatMap(([flag, icon, name, text]) =>
      runtime[flag]
        ? []
        : [issue({ ...settings, id: `runtime:${flag}`, kind: "runtime_unconfigured", icon, name, text })],
    ),
    ...(runtime.reconcileEnabled
      ? []
      : [
          issue({
            ...settings,
            id: "runtime:reconcile",
            kind: "reconcile_off",
            icon: "cloud",
            name: "Cloudflare",
            text: "Updates are off, so changes on the map wait here.",
          }),
        ]),
    ...edgePlugins.flatMap((plugin) =>
      plugin.enabled || CHOICES.has(plugin.name)
        ? []
        : [
            issue({
              ...settings,
              id: `plugin:${plugin.name}`,
              kind: "edge_plugin_off",
              icon: "plug",
              name: plugin.name,
              text: "Off, so its cards do not work.",
              facts: plugin.reason === undefined ? [] : [["Reason", plugin.reason]],
            }),
          ],
    ),
  ];
}

const JOB_NAME: Readonly<Record<string, string>> = {
  action: "An Action",
  "exec.run": "A command",
  backup: "A backup",
};

/** The titles of the Actions of a card that are failing. */
function failingTitles({ graph, cardAlerts }: HealthInput, cardId: string): string[] {
  const card = graph.cards.get(cardId as CardId);
  const names = alertsOf(cardAlerts, cardId)?.actions ?? [];
  return card === undefined
    ? []
    : actionsOf(card).flatMap(({ name, title }) => (names.includes(name) ? [title] : []));
}

/** One failed or lost Job, for Health and for its row on the card. null: no kind that Health lists. */
export function jobIssue(graph: Graph, job: JobView, at: number): Issue | null {
  const { cardId, state } = job;
  const what = JOB_NAME[job.kind];
  if (cardId === null || what === undefined || (state !== "failed" && state !== "lost")) return null;
  const lost = state === "lost";
  return issue({
    id: `job:${job.jobId}`,
    kind: job.kind === "action" ? "action_failing" : "job_failed",
    when: "later",
    icon: job.kind === "backup" ? "database" : "command",
    name: title(graph, cardId),
    text: lost ? `${what} lost its machine.` : `${what} failed.`,
    since: at,
    facts: [
      ...(job.summary === null ? [] : [["Result", job.summary] as const]),
      ...(job.exitCode === null ? [] : [["Exit code", String(job.exitCode)] as const]),
    ],
    advice: {
      steps: lost
        ? [
            "Check that its machine is back.",
            "Nobody knows how far it came, so look before you run it again.",
          ]
        : [
            hasOutput(job) ? "Read the end of its output." : "Read why in the list of its runs.",
            "Run it again once you changed something.",
          ],
      command: hasOutput(job)
        ? command(
            ["jobs", "logs", cardId, job.jobId],
            { level: "control", op: "jobs.output" },
            { caller: job.caller },
          )
        : command(["jobs", cardId], { level: "view", op: "jobs.list" }),
    },
    cardId,
    fix: { kind: "activity", cardId },
  });
}

function actionIssues(input: HealthInput): Issue[] {
  const { graph } = input;
  /** The newest failure of each card and kind: one broken Action is one issue, however often it ran. */
  const seen = new Set<string>();
  const failed = input.failures
    .toSorted((a, b) => b.at - a.at)
    .flatMap((item): Issue[] => {
      if (item.kind !== "job" || item.cardId === null) return [];
      const { job } = item;
      // Another issue of the card names the Actions that are failing already.
      const byItself = job.kind === "action" && (job.execution?.origin ?? "request") !== "request";
      if (byItself && failingTitles(input, item.cardId).some((name) => job.summary?.includes(`: ${name}`)))
        return [];
      const key = `${item.cardId} ${job.kind}`;
      const found = jobIssue(graph, { ...job, cardId: item.cardId as CardId }, item.at);
      if (found === null || seen.has(key)) return [];
      seen.add(key);
      return [found];
    });
  const runs = input.waitingRuns.map((run) =>
    issue({
      id: `run:${run.cardId}:${run.runId}`,
      kind: "pr_waiting",
      when: "later",
      icon: "branch",
      name: title(graph, run.cardId),
      text: `${run.actor} waits for you to allow “${run.title}”.`,
      cardId: run.cardId,
      fix: { kind: "allow-run", cardId: run.cardId, runId: run.runId },
    }),
  );
  return [...runs, ...failed];
}

// ── Containment and proxies (K-701, K-818) ──────────────────────────────────

/** A host process or plugin beside the containers: an external capability, or a workload that is no container. */
const isHostTool = (card: Card) =>
  capabilityKeys(card).some((key) => externalPluginOf(key) !== null) ||
  workloadDriver(card) === "local-port" ||
  workloadDriver(card) === "port";

/**
 * The loopback mesh and Compose guard of each machine whose daemon reported to this tab. Only `liveMachines` carries
 * the effective `mesh`, `uidCheck` and `composeGuard` of protocol 4.6: an older daemon reports none of them, so it
 * reads as an unchecked mesh and an unguarded machine, which it is.
 */
function containmentIssues(input: HealthInput): Issue[] {
  const { graph, liveMachines } = input;
  return Object.entries(liveMachines ?? {}).flatMap(([placeId, live]): Issue[] => {
    const place = graph.cards.get(placeId as CardId);
    if (place === undefined || !isMachineCard(place)) return [];
    const cards = cardsOn(graph, place.id);
    const compose = cards.filter((card) => workloadDriver(card) === "compose");
    const tools = cards.filter(isHostTool);
    const risk = (kind: string, text: string, detail: string, facts: readonly Fact[] = []) =>
      issue({
        id: `${kind}:${place.id}`,
        kind,
        when: "later",
        icon: "lock",
        name: cardFace(place).title,
        text,
        detail,
        facts,
        cardId: place.id,
        fix: { kind: "card", cardId: place.id },
      });
    const mixed =
      live.mesh !== "off" && compose.length > 0 && tools.length > 0 && live.uidCheck !== "enforced";
    return [
      ...(mixed
        ? [
            risk(
              "mixed_host_loopback",
              `Its apps can reach your other machines through ${names(tools)}.`,
              "Turn the loopback mesh off on the machine card, or run agents under their own OS user on Linux.",
            ),
          ]
        : live.mesh === "loopback" && live.uidCheck === "unsupported"
          ? [
              risk(
                "server_mesh_unchecked",
                "Any program on it can reach your other machines.",
                "Turn the loopback mesh off on the machine card if nothing here needs it.",
              ),
            ]
          : []),
      ...(compose.length > 0 && live.composeGuard !== true
        ? [
            risk(
              "machine_unguarded",
              "Needs an update: it runs apps without checking what they may touch.",
              "A deploy here can mount host folders, use devices or run as root. Version 4.6 or later checks that.",
              [["Version", live.version]],
            ),
          ]
        : []),
    ];
  });
}

/** An active Wire of everyone that lets anyone call the proxy with no approval: it spends the key of the proxy. */
const spendsPublicly = (wire: Wire, now: number) =>
  wire.who === EVERYONE_MEMBER_ID &&
  isActive(wire, now) &&
  wire.asks === null &&
  (wire.level === "use" || wire.level === "control") &&
  (wire.ops === null || wire.ops.some((pattern) => opPatternCovers(pattern, PROXY_CALL_OP)));

/** The secret headers of a proxy config: `auth` as one header or a list of them. */
function proxyKeys(card: Card): string[] {
  const auth = capabilityConfig(card, "proxy")?.["auth"];
  const list = Array.isArray(auth) ? auth : auth === undefined || auth === null ? [] : [auth];
  return list.flatMap((each) => (isRecord(each) && typeof each.key === "string" ? [each.key] : []));
}

const hostOf = (text: unknown): string | null => {
  if (typeof text !== "string") return null;
  const withScheme = text.includes("://") ? text : `https://${text}`;
  return URL.canParse(withScheme) ? new URL(withScheme).hostname.toLowerCase() : null;
};

function proxyIssues(input: HealthInput): Issue[] {
  const { graph, now } = input;
  const proxies = [...graph.cards.values()].filter((card) => capabilityConfig(card, "proxy") !== null);
  const machineLeaves = [...graph.members.values()].filter(
    (member) => member.kind === "leaf" && member.verifier === "place",
  );
  return proxies.flatMap((proxy): Issue[] => {
    const base = {
      icon: "token",
      name: cardFace(proxy).title,
      cardId: proxy.id,
      fix: { kind: "card", cardId: proxy.id, label: "Change access" },
    } as const;
    const publicWire = effectiveWires(graph, cardTarget(proxy.id)).find((wire) => spendsPublicly(wire, now));
    // A machine that reads the key of the proxy itself can hand it to its apps, which then skip the proxy's rules.
    const vault = graph.cards.get((linksOf(proxy, "uses")[0]?.toCardId ?? proxy.id) as CardId);
    const readers =
      vault === undefined
        ? []
        : machineLeaves.filter((leaf) =>
            proxyKeys(proxy).some(
              (key) =>
                cardOpGate(graph, leaf.id as MemberId, vault, "control", secretReadOp(key), now).kind ===
                "allow",
            ),
          );
    // The upstream of the proxy is an app on the map that callers also reach without it.
    const upstream = hostOf(capabilityConfig(proxy, "proxy")?.["baseUrl"]);
    const backends =
      upstream === null
        ? []
        : [...graph.cards.values()].filter(
            (card) =>
              card.id !== proxy.id &&
              workloadDriver(card) !== null &&
              hostOf(cardFace(card).address) === upstream &&
              effectiveWires(graph, cardTarget(card.id)).some(
                (wire) => isActive(wire, now) && wire.level !== "view",
              ),
          );
    return [
      ...(publicWire === undefined
        ? []
        : [
            issue({
              ...base,
              id: `public_proxy_spend:${proxy.id}`,
              kind: "public_proxy_spend",
              when: "now",
              text: `Anyone on the internet can spend its key${publicWire.targetKind === "room" ? ", through its Room" : ""}.`,
              detail: "Remove the Wire of everyone. Give callers a Wire of their own or a proxy token.",
            }),
          ]),
      ...(readers.length === 0 && backends.length === 0
        ? []
        : [
            issue({
              ...base,
              id: `proxy_backend_bypass:${proxy.id}`,
              kind: "proxy_backend_bypass",
              when: "later",
              text:
                readers.length > 0
                  ? `${readers.map((leaf) => leaf.name).join(", ")} can read its key and skip its rules.`
                  : `Callers reach ${names(backends)} without it, so they skip its rules.`,
              detail:
                "Keep the key on a vault that only the proxy reads. Reach the app only through the proxy.",
            }),
          ]),
    ];
  });
}

// ── Reported card issues (`card-issue`) ─────────────────────────────────────

const reportedIssues = (input: HealthInput): Issue[] =>
  Object.entries(input.cardIssues ?? {}).flatMap(([cardId, reported]) => {
    const card = input.graph.cards.get(cardId as CardId);
    if (card === undefined) return [];
    return reported
      .filter((each) => ISSUE_KIND_PATTERN.test(each.kind))
      .map((each) => {
        const words = each.kind.slice(each.kind.indexOf(".") + 1).replace(/[_-]+/g, " ");
        return issue({
          id: `card-issue:${card.id}:${each.kind}:${each.slotId ?? ""}`,
          kind: each.kind,
          when: each.severity === "critical" ? "now" : "later",
          icon: each.kind.startsWith("machine_") ? "machine" : "plug",
          name: cardFace(card).title,
          // The text that its plugin sent, or else the words of the kind.
          text: each.detail ?? `${words.charAt(0).toUpperCase()}${words.slice(1)}.`,
          since: each.since,
          facts: [["Reported as", each.kind]],
          cardId: card.id,
          fix: { kind: "card", cardId: card.id },
        });
      });
  });

// ── The free plan ───────────────────────────────────────────────────────────

const count = (value: number) => Math.round(value).toLocaleString("en-US");

/** A quota amount in its unit: requests and rows as counts, duration in GB-s, storage in GB. */
export function usageAmount(quota: Pick<UsageQuotaView, "unit">, value: number): string {
  if (quota.unit === "bytes") return storageText(value);
  return quota.unit === "GB-s" ? `${count(value)} GB-s` : count(value);
}

/** `:account` lets Cloudflare fill in the account of the person who opens it. */
const PLAN: Fix = {
  kind: "link",
  label: "Open your plan",
  href: "https://dash.cloudflare.com/?to=/:account/workers/plans",
};
const STORAGE_KIND: Readonly<Record<StorageKind, string>> = {
  sites: "Sites",
  files: "Files",
  backups: "Backups",
  other: "Other",
};

/** Storage above the free 10 GB costs money and stops nothing, so it never needs somebody now. */
function storageIssue(input: HealthInput, quota: UsageQuotaView, used: number): Issue {
  const parts = input.usage?.storage;
  const kinds = Object.entries(parts?.kinds ?? {}).toSorted(([, a], [, b]) => b - a) as [
    StorageKind,
    number,
  ][];
  const cards = (parts?.cards ?? []).filter((each) => input.graph.cards.has(each.id as CardId));
  const largest = cards[0]?.id as CardId | undefined;
  const most = kinds[0] === undefined ? "" : ` Mostly ${STORAGE_KIND[kinds[0][0]].toLowerCase()}.`;
  const cost = storageCost(used);
  return issue({
    id: `usage:${quota.key}`,
    kind: "usage_quota",
    when: "later",
    icon: "database",
    name: "Storage",
    text:
      (cost > 0
        ? `${storageText(used)} used. The part above the free 10 GB costs ${dollars(cost)} a month.`
        : `${storageText(used)} of the free 10 GB used. More costs $${STORAGE_PRICE} per GB a month.`) + most,
    facts: [
      ...kinds.map(([kind, bytes]): Fact => [STORAGE_KIND[kind], storageText(bytes)]),
      ...cards.slice(0, 5).map((each): Fact => [title(input.graph, each.id), storageText(each.bytes)]),
    ],
    cardId: null,
    fix:
      largest === undefined
        ? {
            kind: "link",
            label: "Open storage",
            href: "https://dash.cloudflare.com/?to=/:account/r2/overview",
          }
        : { kind: "card", cardId: largest, label: `Open ${title(input.graph, largest)}` },
  });
}

/** `:account` lets Cloudflare fill in the account of the person who opens it. */
const SEATS: Fix = {
  kind: "link",
  label: "Open the users",
  href: "https://one.dash.cloudflare.com/?to=/:account/team-resources/users",
};

/** A full account lets nobody new sign in, the people of this kitshn included. */
const seatsIssue = (quota: UsageQuotaView, used: number): Issue =>
  issue({
    id: `usage:${quota.key}`,
    kind: "usage_quota",
    when: quota.tier === 100 ? "now" : "later",
    icon: "person",
    name: quota.label,
    text:
      quota.tier === 100
        ? "Every free sign-in seat of the Cloudflare account is in use, so nobody new can sign in."
        : `${used} of ${quota.limit} free sign-in seats are in use. At ${quota.limit} nobody new can sign in.`,
    facts: [],
    cardId: null,
    fix: SEATS,
  });

/** `access/signed-in`: the Sites that let anyone sign in take no new people now. */
const signInIssues = (input: HealthInput): Issue[] =>
  input.usage?.signIn?.open === false
    ? [
        issue({
          id: "sign-in:closed",
          kind: "usage_quota",
          when: "now",
          icon: "person",
          name: "Sites for anyone who signs in",
          text: `New people cannot sign in now. ${input.usage.signIn.reason ?? ""}`.trim(),
          facts: [],
          cardId: null,
          fix: SEATS,
        }),
      ]
    : [];

/** The quotas at 90% or more, and the anomalies that the Worker flagged. 80% shows on its bar only. */
function usageIssues(input: HealthInput): Issue[] {
  const { usage, graph, now } = input;
  if (!usage) return [];
  /** Each daily quota starts again at 00:00 UTC. */
  const resets = `It starts again in ${span((Math.floor(now / DAY) + 1) * DAY - now)}.`;
  const quotas = usage.quotas.flatMap((quota): Issue[] => {
    if (quota.used === null || quota.tier < 90) return [];
    if (quota.key === "r2Bytes") return [storageIssue(input, quota, quota.used)];
    if (quota.key === "accessSeats") return [seatsIssue(quota, quota.used)];
    const spent = quota.tier === 100;
    const culprit = topCulprit(usage.cards, [], quota.key)?.id as CardId | undefined;
    return [
      issue({
        id: `usage:${quota.key}`,
        kind: "usage_quota",
        // Whoever reads this got an answer, so nothing is broken yet.
        when: "later",
        icon: "bolt",
        name: quota.label,
        text: spent
          ? usage.plan?.assumed
            ? `${OVER_FREE_LIMIT} If this account has the paid plan, say so below.`
            : OVER_FREE_LIMIT
          : `${quota.percent}% of today's free limit is used. ${resets}`,
        facts: [["Used", `${usageAmount(quota, quota.used)} of ${usageAmount(quota, quota.limit)}`]],
        cardId: null,
        fix:
          spent || culprit === undefined || !graph.cards.has(culprit)
            ? PLAN
            : { kind: "card", cardId: culprit, label: `Open ${title(graph, culprit)}` },
      }),
    ];
  });
  const anomalies = usage.anomalies.map((anomaly) => {
    const { culprit } = anomaly;
    const cardId =
      culprit?.kind === "card" && graph.cards.has(culprit.id as CardId) ? (culprit.id as CardId) : null;
    return issue({
      id: `usage-anomaly:${anomaly.id}`,
      kind: "usage_anomaly",
      when: "later",
      icon: "bolt",
      name: cardId === null ? "Unusual usage" : title(graph, cardId),
      text: `${anomaly.kind === "spike" ? "Uses more than on other days" : usage.plan?.plan === "paid" ? "Uses far more than on other days" : "Uses most of the free plan"}: ${anomaly.reason}`,
      facts: culprit?.kind === "op" ? [["Operation", culprit.id]] : [],
      cardId,
      fix: cardId === null ? PLAN : { kind: "card", cardId },
    });
  });
  const refused = planRefused(usage);
  const plan =
    refused === null
      ? []
      : [
          issue({
            id: "usage:plan",
            kind: "usage_quota",
            when: "now",
            icon: "bolt",
            name: "Cloudflare plan",
            text: `${refused} So nothing warns before the next time.`,
            facts: [],
            cardId: null,
            fix: { kind: "free-plan" },
          }),
        ];
  return [...plan, ...signInIssues(input), ...quotas, ...anomalies];
}

/** One entry for each person or agent. It goes by itself some days after the last such call. */
const programIssues = ({ oldPrograms, graph }: HealthInput): Issue[] =>
  (oldPrograms ?? []).flatMap(({ memberId, program, at }) => {
    const name = graph.members.get(memberId as MemberId)?.name;
    // Somebody whom an owner removed since.
    if (name === undefined) return [];
    const what = program === "desktop" ? "Kitshn Desktop" : "command line";
    return issue({
      id: `client:${memberId}`,
      kind: "client_old",
      when: "later",
      icon: "command",
      name,
      text: `Uses an old ${what}. Update kitshn there.`,
      detail: "A joined computer updates it by itself. This entry goes three days after the last such call.",
      facts: [["Last call", new Date(at).toLocaleString()]],
      cardId: null,
      fix: {
        kind: "link",
        label: "Download",
        href: "https://github.com/Yarden-zamir/kitshn/releases/latest",
      },
    });
  });

/** What to do before kitshn changes over by itself. */
const moveIssues = ({ approvalsWait }: HealthInput): Issue[] =>
  approvalsWait
    ? [
        issue({
          id: "approvals:wait",
          kind: "approvals_wait",
          when: "later",
          icon: "key",
          name: "New approvals",
          text: `${approvalsWait.stops ? "kitshn waits with a change." : "kitshn changes over soon."} ${approvalsWait.text}`,
          detail: approvalsWait.stops
            ? "Everything works as before until then. kitshn tries again each day."
            : "kitshn does not wait for this. But if that passkey fails later, only the installer can turn the new approvals off.",
          facts: [],
          cardId: null,
          fix: { kind: "settings" },
        }),
      ]
    : [];

/** The way back after a loss is missing. Nobody notices that today. */
function copyIssues({ copies, now }: HealthInput): Issue[] {
  const failing = copies ? copiesFailing(copies, now) : null;
  const behind = copies ? machineBehind(copies, now) : null;
  const entry = { when: "later", icon: "database", cardId: null, fix: { kind: "copies" } } as const;
  return [
    ...(failing === null
      ? []
      : [issue({ ...entry, id: "copies", kind: "copies_failing", name: "Copies of kitshn", ...failing })]),
    ...(behind === null
      ? []
      : [
          issue({
            ...entry,
            id: "copies-machine",
            kind: "copies_machine",
            name: `Copies on ${behind.name ?? "a machine"}`,
            text: behind.text,
            since: behind.since,
          }),
        ]),
  ];
}

/** GitHub does not send what a subscription waits for, so nothing ever starts. */
const gitHubIssues = ({ github }: HealthInput): Issue[] =>
  (github ?? []).map(({ text, url }) =>
    issue({
      id: `github:${url}:${text}`,
      kind: "github_webhook",
      when: "later",
      icon: "bolt",
      name: "GitHub App",
      text: url === null ? text : `${text} GitHub.`,
      cardId: null,
      fix: url === null ? { kind: "settings" } : { kind: "link", label: "Open GitHub", href: url },
    }),
  );

/** An upload to such a Site starts nothing, although a handler of its Room waits for one. */
const missedFiles = ({ graph, waits }: HealthInput): Issue[] =>
  (waits?.files ?? []).map((cardId) =>
    issue({
      id: `files:${cardId}`,
      kind: "files_missed",
      when: "later",
      icon: "bolt",
      name: title(graph, cardId),
      text: "New files start nothing, because their handler is for the whole Room.",
      detail: missedFilesText([title(graph, cardId)]),
      cardId,
      fix: { kind: "card", cardId },
    }),
  );

/** One entry for the whole list, until nothing is left on it. */
function returnIssues({ returned }: HealthInput): Issue[] {
  const left = returned ? leftToDo(returned) : 0;
  return left === 0
    ? []
    : [
        issue({
          id: "returned",
          kind: "return_left",
          when: "later",
          icon: "database",
          name: "Back from a copy",
          text: `${plural(left, "thing is", "things are")} left to do.`,
          cardId: null,
          fix: { kind: "return" },
        }),
      ];
}

/** Every issue, "Fix now" first. */
export function healthIssues(input: HealthInput): Issue[] {
  const offline = offlineMachines(input);
  const apps = appIssues(input, offline);
  const missing = new Set(apps.flatMap((each) => (each.kind === "app_missing" ? [each.cardId] : [])));
  // What the old computer said of a missing app is no longer true, and the one line says what to do.
  const current = (each: Issue) =>
    each.kind === "app_missing" || each.kind === "pr_waiting" || !missing.has(each.cardId);
  const all = [
    // First, because it explains much of what follows.
    ...returnIssues(input),
    ...sshIssues(input),
    ...machineIssues(input, offline),
    ...waitIssues(input),
    ...apps.filter(current),
    ...cloudflareIssues(input),
    ...reportedIssues(input).filter(current),
    ...actionIssues(input).filter(current),
    ...permissionIssues(input),
    ...usageIssues(input),
    ...proxyIssues(input),
    ...integrationIssues(input),
    ...gitHubIssues(input),
    ...missedFiles(input),
    ...copyIssues(input),
    ...programIssues(input),
    ...moveIssues(input),
    ...containmentIssues(input),
  ];
  return [...all.filter((each) => each.when === "now"), ...all.filter((each) => each.when === "later")];
}

// ── Ignoring (`notify_mutes` of the viewer) ─────────────────────────────────

/** Until when a mute holds: an epoch time, or `forever`. */
export type MuteUntil = number | "forever";

/** The mutes of the viewer by key: `<kind>` for every card, `<kind>@<cardId>` for one card. */
export type IssueMutes = Readonly<Record<string, MuteUntil>>;

/**
 * `GET /api/notifications` (`mutes`) and `POST /api/notifications/mute` with `{ kind, cardId?, until }`. `until: null`
 * ends the mute. The Worker keeps the mutes per viewer, so the same rule also stops its Web Push.
 */
export interface IssueMutesSource {
  readonly read: () => Promise<IssueMutes>;
  readonly mute: (kind: string, cardId: string | null, until: MuteUntil | null) => Promise<void>;
}

const isMuteUntil = (value: unknown): value is MuteUntil => value === "forever" || typeof value === "number";

/** The mutes of a `GET /api/notifications` body. Keys that are no issue kind (a notification kind such as `ask`) stay. */
export function decodeMutes(body: unknown): IssueMutes {
  const mutes = isRecord(body) ? body.mutes : undefined;
  if (!isRecord(mutes)) throw new Error("/api/notifications: no mutes");
  return Object.fromEntries(
    Object.entries(mutes).filter((entry): entry is [string, MuteUntil] => isMuteUntil(entry[1])),
  );
}

export const httpIssueMutes: IssueMutesSource = {
  read: async () => decodeMutes(await getJson("/api/notifications")),
  async mute(kind, cardId, until) {
    const path = "/api/notifications/mute";
    const response = await fetchWithAuthRedirect(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, ...(cardId === null ? {} : { cardId }), until }),
      },
      false,
      true,
    );
    const answer: unknown = await response.json().catch(() => null);
    if (isRecord(answer) && answer.ok === true) return;
    const error = isRecord(answer) && isRecord(answer.error) ? answer.error : null;
    throw new Error(typeof error?.message === "string" ? error.message : `${path}: HTTP ${response.status}`);
  },
};

/**
 * The mutes source of a panels source: the demo registers its own, every other source reads the Worker. A WeakMap, so
 * the Health view takes it from the `panels` that it already gets.
 */
const mutesByPanels = new WeakMap<object, IssueMutesSource>();
export const registerIssueMutes = (panels: object, source: IssueMutesSource) => {
  mutesByPanels.set(panels, source);
};
export const issueMutesFor = (panels: object): IssueMutesSource =>
  mutesByPanels.get(panels) ?? httpIssueMutes;

/** One mute rule that holds now, for the ignored list. */
export interface MuteRule {
  readonly key: string;
  readonly kind: string;
  /** null: every card. */
  readonly cardId: string | null;
  readonly until: MuteUntil;
}

/** The rules that hold at `now`, by kind then card; a key that is no issue mute (a notification kind) is left out. */
export function activeRules(mutes: IssueMutes, now: number): MuteRule[] {
  return Object.entries(mutes)
    .flatMap(([key, until]): MuteRule[] => {
      if (until !== "forever" && until <= now) return [];
      const parsed = parseIssueMuteKey(key);
      return parsed === null || !isHealthKind(parsed.kind)
        ? []
        : [{ key, kind: parsed.kind, cardId: parsed.cardId, until }];
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || (a.cardId ?? "").localeCompare(b.cardId ?? ""));
}

/** The issues apart: those the viewer sees, and those that a mute hides. Nothing reads as resolved. */
export function splitIssues(
  issues: readonly Issue[],
  mutes: IssueMutes,
  now: number,
): { readonly visible: Issue[]; readonly ignored: Issue[] } {
  const visible: Issue[] = [];
  const ignored: Issue[] = [];
  for (const issue of issues)
    (isIssueMuted(mutes, issue.kind, issue.cardId, now) ? ignored : visible).push(issue);
  return { visible, ignored };
}

/** The keys that hide `issue` now: the rule of its kind and the rule of its kind on its card. Un-ignore ends both. */
export const rulesHiding = (issue: Issue, mutes: IssueMutes, now: number): string[] =>
  [
    issueMuteKey(issue.kind),
    ...(issue.cardId === null ? [] : [issueMuteKey(issue.kind, issue.cardId)]),
  ].filter((key) => {
    const until = mutes[key];
    return until === "forever" || (typeof until === "number" && until > now);
  });
