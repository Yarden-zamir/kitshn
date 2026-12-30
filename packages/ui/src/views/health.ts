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
  type CardIssue,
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
// oxlint-disable-next-line no-restricted-imports -- Mute needs no more than the login.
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
import type { EnvChecks } from "../rooms/use-env-checks.ts";
import { cardOpGate } from "../rooms/impact.ts";
import { hasOutput } from "../rooms/jobs.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { command, look, type Advice, type Steps } from "./advice.ts";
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
  machine_session: "Machine not connected well",
  machine_ssh: "Terminal of a machine not ready",
  machine_unguarded: "Machine does not check its apps",
  machine_disk: "Disk nearly full",
  machine_marker: "Backup or restore did not finish",
  app_health: "App not well",
  app_drift: "App runs with old settings",
  app_missing: "App not on its new computer",
  env_blocked: "Next deploy blocked",
  key_expired: "Key expired",
  key_expiring: "Key expires soon",
  wire_expiring: "Access ends soon",
  action_failing: "Action fails",
  job_failed: "Command or backup failed",
  pr_waiting: "Run waits for your OK",
  pause_active: "kitshn paused",
  plugin_unregistered: "Plugin not set up",
  mixed_host_loopback: "Apps can reach other machines",
  server_mesh_unchecked: "Programs can reach other machines",
  proxy_backend_bypass: "Rules of a proxy can be skipped",
  public_proxy_spend: "Anyone can spend a key",
  wire_public: "Anyone can do more than look",
  visitors_ask: "Visitors can ask for access",
  cloudflare_problem: "Cloudflare problem",
  runtime_unconfigured: "Integration not set up",
  reconcile_off: "Cloudflare gets no changes",
  github_webhook: "GitHub tells kitshn too little",
  files_missed: "New files start nothing",
  copies_failing: "No working copy of kitshn",
  copies_machine: "Copies on a machine out of date",
  return_left: "Left to do after a return",
  update_waits: "Update of a machine waits",
  tunnel_single: "Only one connection to Cloudflare",
  tunnel_large: "Large answers get lost",
  site_closed: "App closed while it goes back in time",
  edge_plugin_off: "Built-in plugin off",
  daemon_legacy: "Old version on a machine",
  client_old: "Old command line",
  approvals_wait: "New approvals",
  passkey_login: "Passkeys do not count",
  passkey_only: "One way in",
  share_counts: "Share counts again",
  usage_quota: "Free plan limit near",
  usage_anomaly: "Unusual usage",
};

const spaced = (text: string) => text.replace(/[_-]+/g, " ");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A plugin kind in words: `camera.storage_low` reads `Camera: storage low`. */
const pluginKindText = (kind: string) => {
  const dot = kind.indexOf(".");
  return dot < 0
    ? capital(spaced(kind))
    : `${capital(spaced(kind.slice(0, dot)))}: ${spaced(kind.slice(dot + 1))}`;
};

export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? pluginKindText(kind);

/**
 * What is wrong with one card, for the line under its name. The text of an issue can name other cards or people, and the
 * view that shows this line may not know them, so only the kinds below use it.
 */
const CARD_LINE: Readonly<Record<string, string>> = {
  machine_offline: "Offline",
  machine_disk: "Disk nearly full",
  machine_marker: "A backup or restore did not finish",
  machine_unguarded: "Needs an update",
  daemon_legacy: "Runs an old version",
  update_waits: "An update waits",
  app_drift: "Runs with old settings",
  wire_expiring: "A share ends soon",
  wire_public: "Anyone can do more than look",
  visitors_ask: "Visitors can ask for access",
  pr_waiting: "A run waits for your OK",
  mixed_host_loopback: "Its apps can reach your other machines",
  server_mesh_unchecked: "Its programs can reach your other machines",
  proxy_backend_bypass: "Its rules can be skipped",
  public_proxy_spend: "Anyone can spend its key",
  cloudflare_problem: "Its last change did not reach Cloudflare",
  files_missed: "New files start nothing",
  usage_anomaly: "Uses more than on other days",
};
const OWN_TEXT: ReadonlySet<string> = new Set([
  "app_health",
  "app_missing",
  "env_blocked",
  "site_closed",
  "key_expired",
  "key_expiring",
  "action_failing",
  "job_failed",
]);
export const issueLine = ({ kind, text }: { readonly kind: string; readonly text: string }): string =>
  OWN_TEXT.has(kind)
    ? (text.split(". ")[0] ?? text).replace(/\.$/, "")
    : (CARD_LINE[kind] ?? kindLabel(kind));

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
  /** What to do, for the note behind "!". Each kind has to say something. */
  readonly advice: Advice;
  readonly cardId: CardId | null;
  /** Where the responsibility is read from: the card or Room, or null for what an owner of kitshn fixes. */
  readonly target: Target | null;
  readonly fix: Fix;
}

type Draft = Pick<Issue, "id" | "kind" | "when" | "icon" | "name" | "text" | "advice" | "cardId" | "fix"> &
  Partial<Issue>;

const issue = (draft: Draft): Issue => ({
  since: null,
  detail: null,
  facts: [],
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
  /** The version that runs. null for anyone but an owner in person. */
  readonly version?: string | null;
  readonly approvalsWait?: InstallationRead["approvalsWait"];
  readonly passkeyLogin?: InstallationRead["passkeyLogin"];
  readonly passkeyOnly?: boolean;
  /** The shares that count only since kitshn changed over, for an owner. */
  readonly sharesSinceMove?: readonly string[];
  /** What is left to do since kitshn came back from a copy, for an owner. */
  readonly returned?: ReturnedCopy | null;
  /** Failed and lost Jobs from the History feed. */
  readonly failures: readonly HistoryItem[];
  readonly waitingRuns: readonly WaitingRun[];
  /** The env of the apps, as `stores.check` found it: the keys that stop the next deploy. */
  readonly envChecks?: EnvChecks;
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
      detail: "Each machine trusts an SSH key of its own.",
      advice: {
        steps: waiting.every(({ anywhere }) => anywhere === null)
          ? [
              `Run this in an administrator PowerShell on ${one ? "the machine" : "each machine"}.`,
              "The entry goes within a minute after it.",
            ]
          : [
              `Run the first command${one ? "" : " of each machine"} on any computer with kitshn.`,
              "If it says that a password is required, run the second one in a terminal of the machine, as root or as a user with sudo.",
              waiting.some(({ anywhere }) => anywhere === null)
                ? "Windows has one command only, for an administrator PowerShell on that machine. The entry goes within a minute after the last one."
                : "The entry goes within a minute after it.",
            ],
        command: {
          text: first.anywhere ?? first.there,
          needs: null,
          ...(first.anywhere === null ? { on: first.machine.id } : {}),
        },
        commands: waiting.flatMap(({ machine, anywhere, there }): Fact[] => {
          const { title: name } = cardFace(machine);
          return anywhere === null
            ? [[`${name}, in an administrator PowerShell there`, there]]
            : [
                [name, anywhere],
                [`${name}, in a terminal there`, there],
              ];
        }),
      },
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
        advice: {
          steps: [
            "Look on its card whether its update waits for something open there.",
            "Run this on it to compare its version with the one that your kitshn has for it.",
          ],
          command: command(["status"], null, { on: cardId }),
        },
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
              advice: {
                steps: [
                  "Close what its card names, such as an open terminal. The update then starts by itself.",
                  "Or use Update now. It closes them, and stops what runs in them.",
                ],
                command: command(["jobs", card.id], { level: "view", op: "jobs.list" }),
              },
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
              advice: {
                steps: [
                  "Check its network.",
                  "Run this on it. Its pages and open terminals are away for a moment.",
                ],
                command: { text: RESTART_TUNNEL, needs: null, on: card.id },
              },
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
              advice: look(
                ...(tunnel.large.lostSince === undefined
                  ? ([
                      "Nothing to do now. kitshn changed the protocol of the tunnel, and that helped.",
                      "If it comes back often, look for a VPN on the machine. One can cause this.",
                    ] as const)
                  : ([
                      "Turn off a VPN on the machine, if it has one. That can cause this.",
                      "Try another network there.",
                    ] as const)),
              ),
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
        advice: look(
          "Give it some minutes. kitshn tries again every minute.",
          wait.undo !== null
            ? "Or press Undo under Earlier data on its card. It opens with the data from before."
            : "Look under Earlier data on its card, which says what it does now.",
        ),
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
        advice:
          workloadDriver(card) === "compose"
            ? {
                steps: [
                  "Check on its card that this is the machine where it should run.",
                  "Deploy it again. If kitshn cannot do that itself, it names the command for its repository.",
                ],
                command: command(["redeploy", card.id], { level: "control", op: "deploy.redeploy" }),
              }
            : look(
                "Check on its card that this is the machine where it should run.",
                "Start the app there, and give the card its port again.",
              ),
        cardId: card.id,
        fix: { kind: workloadDriver(card) === "compose" ? "redeploy" : "card", cardId: card.id },
      }),
    ];
  });
  return [...missing, ...sick, ...drifted];
}

/** The app runs on, but its next deploy stops until somebody gives the keys a value. */
const envIssues = ({ graph, envChecks }: HealthInput, offline: ReadonlyMap<CardId, Card>): Issue[] =>
  [...(envChecks ?? [])].flatMap(([cardId, check]): Issue[] => {
    const keys = check.blocksDeploy;
    const card = graph.cards.get(cardId);
    if (card === undefined || keys.length === 0) return [];
    if (card.placeId !== null && offline.has(card.placeId)) return [];
    return [
      issue({
        id: `env:${cardId}`,
        kind: "env_blocked",
        when: "later",
        icon: "key",
        name: cardFace(card).title,
        text: `${plural(keys.length, "env key stops", "env keys stop")} the next deploy.`,
        detail: "What runs now goes on.",
        advice: look(
          "Open Env & Stores on its card. Each key there says what it misses.",
          "Give it a value there, or in the vault that it reads.",
          "Then deploy as before.",
        ),
        facts: [[keys.length === 1 ? "Key" : "Keys", keys.join(", ")]],
        cardId,
        fix: { kind: "card", cardId },
      }),
    ];
  });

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
              advice: look(
                "Look on its card which key it is.",
                "Make a new one where the key comes from, and save it on the card.",
                "Deploy the apps that read it, so that they take the new one.",
              ),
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
  const active = [...graph.wires.values()].filter((wire) => isActive(wire, now));
  const about = (wire: Wire) => {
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
    const access = (...steps: Steps): Advice => ({
      steps,
      command: cardId === null ? null : command(["access", cardId], null),
    });
    return { base, access };
  };
  const since = active
    .filter(({ id }) => input.sharesSinceMove?.includes(id))
    .map((wire) => {
      const { base, access } = about(wire);
      return issue({
        ...base,
        id: `counts:${wire.id}`,
        kind: "share_counts",
        when: "later",
        icon: "key",
        text: `${graph.members.get(wire.who)?.name ?? wire.who} can ${CAN[wire.level]} it again.`,
        detail:
          "This share gave nothing until kitshn changed over to its new approvals. Now it gives what it says, on its conditions.",
        advice: access(
          "Decide whether this share may stay. Nothing is broken.",
          "If not, change or remove it under Access.",
          "If it may stay, ignore this. It goes away by itself after four weeks.",
        ),
      });
    });
  const wires = active.flatMap((wire): Issue[] => {
    const { base, access } = about(wire);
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
          advice: access(
            "Decide whether strangers should be able to ask at all. Nothing is broken.",
            "If not, remove the share of Everyone under Access.",
          ),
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
          advice: access(
            "Decide whether everybody should be able to do that.",
            wire.level === "view"
              ? "If not, remove the share of Everyone under Access."
              : "If not, set the share of Everyone to view under Access, or remove it.",
          ),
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
          advice: access(
            "Nothing to do if the access may end.",
            "Else give the share a later end under Access.",
          ),
        }),
      ];
    return [];
  });
  return [...keys, ...since, ...wires];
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

/** Cloudflare's own words are in the details of Health. */
function cloudflareAdvice(why: {
  readonly guarded: boolean;
  readonly taking: boolean;
  readonly holder: string | null;
  readonly offered: boolean;
  readonly exposed: boolean;
}): Advice {
  if (why.guarded)
    return look(
      "Open Zero Trust, Access, Applications at Cloudflare and look at that application.",
      "Then do what the text above says, in that order.",
    );
  if (why.taking) return look("Nothing to do. kitshn takes the address over by itself.");
  if (why.holder !== null)
    return look(
      "Open Workers & Pages at Cloudflare and look what that Worker does.",
      why.offered
        ? "If nobody needs it at this address, take the address over."
        : "If nobody needs it at this address, take the address off that Worker. Else give the card another one.",
    );
  return why.exposed
    ? look(
        "Put nothing private there until this is gone.",
        "Read Cloudflare's own words in the details in Health.",
        "If they name a permission, check the token under Settings, Infrastructure.",
      )
    : look(
        "Give kitshn a moment. It tries again by itself.",
        "If it stays, read Cloudflare's own words in the details in Health.",
        "If they name a permission, check the token under Settings, Infrastructure.",
      );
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
      advice: cloudflareAdvice({
        guarded: guard != null,
        taking: worst.takeover === "approved",
        holder: holder ?? null,
        offered,
        exposed: effect === "exposed",
      }),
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
  [
    "cloudflareApiConfigured",
    "cloud",
    "Cloudflare",
    "Not connected, so no change on the map reaches it.",
    look(
      "Look under Settings, This installation. CLOUDFLARE_API_TOKEN is off there.",
      "Run the kitshn installer again with a token for your Cloudflare account.",
    ),
  ],
  [
    "storesConfigured",
    "lock",
    "Secrets",
    "Not set up, so no card can keep a secret.",
    look(
      "Look under Settings, This installation. KITSHN_STORES_KEY is off there.",
      "Run the kitshn installer again. It makes that key.",
    ),
  ],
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
            advice: look(
              "Look in History who paused it, and ask why.",
              lockdown
                ? "Resume once that is settled. Public sites then open again."
                : "Resume once that is settled.",
            ),
            cardId: null,
            fix: { kind: "resume" },
          }),
        ];
  if (input.diagnostics === null) return paused;
  const { runtime, edgePlugins } = input.diagnostics.plugins;
  return [
    ...paused,
    ...RUNTIME_NEEDS.flatMap(([flag, icon, name, text, advice]) =>
      runtime[flag]
        ? []
        : [
            issue({
              ...settings,
              id: `runtime:${flag}`,
              kind: "runtime_unconfigured",
              icon,
              name,
              text,
              advice,
            }),
          ],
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
            advice: look(
              "Look under Settings, This installation. KITSHN_V3_RECONCILE is off there.",
              "Find out why somebody turned it off before you change it.",
              "To turn it on, set it to 1 on the Worker kitshn at Cloudflare.",
            ),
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
              advice: look(
                "Read the reason in the details in Health, or in the panel Plugins.",
                "If it names a setting, look under Settings, This installation.",
              ),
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
      advice: look(
        "Read the pull request first. The run gets the previews and secrets of the repository.",
        "Allow it if you trust the change. Else leave it, and it does not run.",
      ),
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
    const risk = (kind: string, text: string, detail: string, advice: Advice, facts: readonly Fact[] = []) =>
      issue({
        id: `${kind}:${place.id}`,
        kind,
        when: "later",
        icon: "lock",
        name: cardFace(place).title,
        text,
        detail,
        facts,
        advice,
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
              "Its apps can reach your other machines.",
              `Its apps and ${names(tools)} share one connection to your other machines, and kitshn cannot tell them apart.`,
              look(
                "Decide whether something on it calls other cards through kitshn.",
                "If not, set Loopback mesh to Off on its card, under Capabilities.",
                "If so, on Linux, run agents there as another user of the system.",
              ),
            ),
          ]
        : live.mesh === "loopback" && live.uidCheck === "unsupported"
          ? [
              risk(
                "server_mesh_unchecked",
                "Its programs can reach your other machines.",
                "kitshn connects your machines with each other, and cannot check on this one which program uses that.",
                look(
                  "Decide whether something on it calls other cards through kitshn.",
                  "If not, set Loopback mesh to Off on its card, under Capabilities.",
                ),
              ),
            ]
          : []),
      ...(compose.length > 0 && live.composeGuard !== true
        ? [
            risk(
              "machine_unguarded",
              "Its old version does not check what an app may touch.",
              "An app that somebody deploys here could read the files of the machine or run as its administrator. Version 4.6 or later refuses that.",
              {
                steps: [
                  "Until then, deploy only apps there that you trust.",
                  "Look on its card whether its update waits for something open there.",
                  "Run this on it to compare its version with the one that your kitshn has for it.",
                ],
                command: command(["status"], null, { on: place.id }),
              },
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
    const access = command(["access", proxy.id], null);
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
              advice: {
                steps: [
                  "See who can use it.",
                  `Remove the share of Everyone${publicWire.targetKind === "room" ? " from its Room" : ""}, under Access.`,
                  "Give each caller a share or a proxy token of their own.",
                ],
                command: access,
              },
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
                  ? `${readers.map((leaf) => leaf.name).join(", ")} can read its key, so its rules do not stop them. Take that access away.`
                  : `People also reach ${names(backends)} directly, so its rules do not stop them. Take that access away.`,
              detail:
                "Keep the key in a vault that only this proxy reads, and let people reach the app only through it.",
              advice:
                readers.length > 0
                  ? look(
                      "Move the key to a vault that only this proxy reads.",
                      "Take the shares away that let a machine read it.",
                    )
                  : look(
                      "Look who can use the app itself, under Access on its card.",
                      "Take those shares away, and share the proxy instead.",
                    ),
            }),
          ]),
    ];
  });
}

// ── Reported card issues (`card-issue`) ─────────────────────────────────────

/** What a machine reports about itself, and what a plugin reports about its card. */
function reportedAdvice({ kind, advice }: CardIssue, cardId: CardId): Advice {
  if (kind === "machine_disk")
    return {
      steps: [
        "See how its disk filled up.",
        "Look on it for what takes the most space. For Docker, docker system df says it.",
        "Free some. This entry goes once 15 % are free.",
      ],
      command: command(["stats", cardId], { level: "view", op: "place.stats" }),
    };
  if (kind === "machine_marker")
    return {
      steps: [
        "Do nothing in a hurry: an app can be paused there, or hold data from before.",
        "Run this on it. The log has the whole text, with the file that it is about.",
        "Look at the data of the app before you remove that file.",
      ],
      command: command(["service", "logs"], null, { on: cardId }),
    };
  const [first, second, third] = advice?.steps ?? [];
  if (kind.includes(".") && first !== undefined)
    return {
      plugin: kind.slice(0, kind.indexOf(".")),
      steps: second === undefined ? [first] : third === undefined ? [first, second] : [first, second, third],
      command: advice?.command ? { text: advice.command, needs: null } : null,
    };
  return look(
    "Look on its card what its plugin shows.",
    "The entry goes when the plugin finds that it is solved.",
  );
}

const reportedIssues = (input: HealthInput): Issue[] =>
  Object.entries(input.cardIssues ?? {}).flatMap(([cardId, reported]) => {
    const card = input.graph.cards.get(cardId as CardId);
    if (card === undefined) return [];
    return reported
      .filter((each) => ISSUE_KIND_PATTERN.test(each.kind))
      .map((each) => {
        const [plugin] = each.kind.split(".");
        const words = spaced(each.kind.slice(each.kind.indexOf(".") + 1));
        return issue({
          id: `card-issue:${card.id}:${each.kind}:${each.slotId ?? ""}`,
          kind: each.kind,
          when: each.severity === "critical" ? "now" : "later",
          icon: each.kind.startsWith("machine_") ? "machine" : "plug",
          name: cardFace(card).title,
          // The text that its plugin sent, or else the words of the kind.
          text:
            each.detail ??
            (each.kind.includes(".")
              ? `Its plugin ${plugin} reports: ${words}. Open the card and look there.`
              : `${capital(words)}.`),
          since: each.since,
          facts: [["Reported as", each.kind]],
          advice: reportedAdvice(each, card.id),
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
    advice: {
      steps: [
        "See in the details in Health what takes the most space.",
        "Decide whether the price is fine. Nothing stops.",
        "If not, look at the largest card for files that nobody needs.",
      ],
      command: command(["usage"], null),
    },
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

const SEATS_ADVICE = look(
  "Open the users of Zero Trust at Cloudflare.",
  "Take the seat of somebody who does not sign in any more. They get one again when they do.",
);

/** A full account lets nobody new sign in, the people of this kitshn included. */
const seatsIssue = (quota: UsageQuotaView, used: number): Issue =>
  issue({
    id: `usage:${quota.key}`,
    kind: "usage_quota",
    advice: SEATS_ADVICE,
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
          advice: SEATS_ADVICE,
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
        advice: {
          steps: [
            "See what used the most today.",
            "Make that app call less often, or wait until the count starts again.",
            "Or take the paid plan at Cloudflare.",
          ],
          command: command(["usage"], null),
        },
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
      advice: {
        steps: [
          "See what used it today.",
          "Look whether more people came, or whether something calls it in a loop.",
        ],
        command: command(["usage"], null),
      },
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
            advice: {
              steps: [
                "Look at Cloudflare which plan this account has.",
                "If it is the free one, set it to Free here, and kitshn warns again before a limit.",
              ],
              command: command(["usage"], null),
            },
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
const programIssues = ({ oldPrograms, version, graph }: HealthInput): Issue[] =>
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
      advice: look(
        "Tell them, or update it if it is yours. A joined computer updates by itself.",
        "Elsewhere, install the release behind the button over the old one.",
      ),
      facts: [["Last call", new Date(at).toLocaleString()]],
      cardId: null,
      fix: {
        kind: "link",
        label: "Download",
        // The supported version can be older than the kitshn that asks for a newer program.
        href: `https://github.com/Yarden-zamir/kitshn/releases/${/^[0-9a-f]{12}$/.test(version ?? "") ? `tag/edge-${version}` : "latest"}`,
      },
    });
  });

const PASSKEY_AT = {
  account: ["Open Cloudflare", "https://one.dash.cloudflare.com"],
  token: ["Open the API tokens", "https://dash.cloudflare.com/?to=/:account/api-tokens"],
  app: ["Open Cloudflare", "https://one.dash.cloudflare.com"],
} as const;
/** Whatever needs a passkey waits for this, also the approvals. */
const passkeyIssues = ({ passkeyLogin }: HealthInput): Issue[] => {
  if (!passkeyLogin) return [];
  const [label, href] = PASSKEY_AT[passkeyLogin.at];
  return [
    issue({
      id: "passkey:login",
      kind: "passkey_login",
      when: "now",
      icon: "key",
      name: "Passkeys do not count",
      text: passkeyLogin.text,
      detail:
        "Shares that need no passkey work as before." +
        (passkeyLogin.at === "account"
          ? " A Site or an app behind a passkey still opens: there Cloudflare decides alone."
          : ""),
      facts: [],
      advice: look(
        "Do what the text above says, in Cloudflare.",
        "Wait a minute and open Health again: this entry is gone then. A passkey login from before still does not count, so each person waits until ten minutes after their last one and then confirms again.",
      ),
      cardId: null,
      fix: { kind: "link", label, href },
    }),
  ];
};
/** Advice before the trouble starts: a passkey login that breaks at Cloudflare locks every owner out of each change. */
const passkeyOnlyIssues = ({ passkeyOnly }: HealthInput): Issue[] =>
  passkeyOnly
    ? [
        issue({
          id: "passkey:only",
          kind: "passkey_only",
          when: "later",
          icon: "key",
          name: "One way in",
          text: "Every full control of kitshn asks for a passkey.",
          detail:
            "If the passkey login in Cloudflare breaks, nobody can change anything here until it works again. Then run the kitshn installer again. It repairs that login.",
          advice: look(
            "Give one person you trust control of kitshn without a passkey. Or keep it as it is, and ignore this.",
            "The entry goes away once somebody has that control.",
          ),
          cardId: null,
          fix: { kind: "room", roomId: KITSHN_ROOM_ID },
        }),
      ]
    : [];
/** What keeps kitshn from changing over to combined approvals. */
const moveIssues = ({ approvalsWait }: HealthInput): Issue[] =>
  approvalsWait
    ? [
        issue({
          id: "approvals:wait",
          kind: "approvals_wait",
          when: "now",
          icon: "key",
          name: "New approvals",
          text: `kitshn cannot ask anybody for an approval until this is done. ${approvalsWait.text}`,
          detail:
            "Whatever needs no approval works as before. kitshn tries again each hour, and changes over by itself then.",
          facts: [],
          advice: {
            steps: ["Do what the text above says.", "Within an hour this entry goes away by itself."],
            command: approvalsWait.command ? { text: approvalsWait.command, needs: null } : null,
          },
          cardId: null,
          fix: { kind: "settings" },
        }),
      ]
    : [];

const SET_UP = {
  storage: "Connect the storage under Settings, Infrastructure.",
  "recovery-key": "Run the kitshn installer again. It makes that key.",
} as const;

/** The way back after a loss is missing. Nobody notices that today. */
function copyIssues({ copies, now }: HealthInput): Issue[] {
  const failing = copies ? copiesFailing(copies, now) : null;
  const behind = copies ? machineBehind(copies, now) : null;
  const entry = { when: "later", icon: "database", cardId: null, fix: { kind: "copies" } } as const;
  return [
    ...(failing === null
      ? []
      : [
          issue({
            ...entry,
            id: "copies",
            kind: "copies_failing",
            name: "Copies of kitshn",
            advice: look(
              copies?.missing ? SET_UP[copies.missing] : "Open Settings, Copies, and press Make a copy now.",
              copies?.missing
                ? "Then press Make a copy now under Settings, Copies."
                : "If it fails, it says why there.",
              "Until then, kitshn export saves one on your computer.",
            ),
            ...failing,
          }),
        ]),
    ...(behind === null
      ? []
      : [
          issue({
            ...entry,
            id: "copies-machine",
            kind: "copies_machine",
            name: `Copies on ${behind.name ?? "a machine"}`,
            text: behind.text,
            advice: look(
              "Look on the card of that machine whether it is on and has free space.",
              "Look under Settings, Copies, what it says about the machine.",
            ),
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
      advice: look(
        url === null ? "Run the kitshn installer again with those two values." : "Do that on GitHub.",
        "Open Health again after that. kitshn checks at most once a minute.",
      ),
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
      advice: look(
        "Make a handler for this Site alone: where.subject names the Site.",
        "Let runOn of the handler name the machine of the Site.",
      ),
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
          advice: look("Open the list. It says for each thing where to do it."),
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
    ...envIssues(input, offline),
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
    ...passkeyIssues(input),
    ...passkeyOnlyIssues(input),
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
