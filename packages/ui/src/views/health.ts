// The Health view: what needs attention now, by area, each with who can fix it and the next step. It reads only what
// kitshn already reports: the map snapshot (card health, key alerts, live machines, pause), the machine and system diagnostics
// reads (owners only), the History feed of failed Actions and the pull request runs that wait at the preview gate.
import {
  EVERYONE_MEMBER_ID,
  asTarget,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  cardTarget,
  isPlaceCard,
  type CardAlerts,
  type CardHealth,
  type CardId,
  type Graph,
  type PauseMode,
  type PlaceLive,
  type RoomId,
  type Target,
} from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import { when } from "../panels/load.tsx";
import type { HealthDiagnostics, Machine, WaitingRun } from "../panels/source.ts";
import { cardFace } from "../rooms/face.ts";
import { HEALTH_BADGES, alertBadge, healthText } from "../rooms/health.ts";

export const HEALTH_AREAS = ["machines", "apps", "permissions", "integrations", "actions"] as const;
export type HealthArea = (typeof HEALTH_AREAS)[number];

export const AREA_LABEL: Readonly<Record<HealthArea, string>> = {
  machines: "Machines",
  apps: "Apps",
  permissions: "Permissions & keys",
  integrations: "Integrations",
  actions: "Actions & runs",
};

/** `critical`: something is down, exposed or failing now. `warning`: it will be, or it needs a person soon. */
type Severity = "critical" | "warning";

/** The next step of an issue; the view turns it into a button. */
export type Fix =
  | { readonly kind: "card" }
  | { readonly kind: "releases" }
  | { readonly kind: "activity" }
  | { readonly kind: "settings" }
  | { readonly kind: "room"; readonly roomId: RoomId }
  | { readonly kind: "allow-run"; readonly runId: string };

export interface Issue {
  /** Stable across reloads, for React keys and tests. */
  readonly id: string;
  readonly area: HealthArea;
  readonly severity: Severity;
  readonly title: string;
  readonly detail: string;
  readonly cardId: CardId | null;
  /** Where the responsibility is read from: the card, or null for a kitshn-wide issue that an owner fixes. */
  readonly target: Target | null;
  readonly fixes: readonly Fix[];
}

export interface HealthInput {
  readonly graph: Graph;
  readonly now: number;
  readonly pauseMode: PauseMode;
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  readonly cardAlerts: Readonly<Record<string, CardAlerts>>;
  readonly connections?: import("../rooms/source.ts").RoomsSnapshot["connections"];
  readonly liveMachines: Readonly<Record<string, PlaceLive>> | undefined;
  /** `GET /api/machines` for an owner; null for anyone else, who sees the machines of the map. */
  readonly machines: readonly Machine[] | null;
  readonly diagnostics: HealthDiagnostics | null;
  /** Failed and lost Jobs from the History feed. */
  readonly failures: readonly HistoryItem[];
  readonly waitingRuns: readonly WaitingRun[];
}

/** A temporary Wire that ends within this window is a warning, so its holder can renew it in time. */
const ENDS_SOON_MS = 24 * 60 * 60_000;

const title = (graph: Graph, cardId: string) => {
  const card = graph.cards.get(cardId as CardId);
  return card === undefined ? cardId : cardFace(card).title;
};

const hours = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
};

function machineIssues(input: HealthInput): Issue[] {
  const { graph, machines, liveMachines } = input;
  const offline = (id: CardId, name: string, detail: string): Issue => ({
    id: `machine:${id}`,
    area: "machines",
    severity: "critical",
    title: `${name} is offline`,
    detail,
    cardId: graph.cards.has(id) ? id : null,
    target: cardTarget(id),
    fixes: graph.cards.has(id) ? [{ kind: "card" }] : [],
  });
  if (machines !== null) {
    return machines.flatMap((machine): Issue[] => {
      if (!machine.online)
        return [offline(machine.id, machine.name, "Start the daemon or reset its key on the machine card.")];
      return [];
    });
  }
  // A viewer who is no owner: the machines of the map whose live state this tab heard, or whose card says offline.
  return [...graph.cards.values()].flatMap((card): Issue[] => {
    if (!isPlaceCard(card) || card.id === PLACE_EDGE_ID) return [];
    const info = input.connections?.[card.id];
    if (info)
      return info.agent === "disconnected"
        ? [offline(card.id, cardFace(card).title, "Ask the machine owner to reconnect the agent.")]
        : [];
    const live = liveMachines !== undefined && Object.hasOwn(liveMachines, card.id);
    const status = cardFace(card).status;
    if (live || status !== "offline") return [];
    return [offline(card.id, cardFace(card).title, "Ask the machine owner to reconnect the daemon.")];
  });
}

function appIssues(input: HealthInput): Issue[] {
  return Object.entries(input.cardHealth).flatMap(([cardId, health]): Issue[] => {
    if (!input.graph.cards.has(cardId as CardId)) return [];
    const badge = HEALTH_BADGES[health.state];
    const restarts = health.restarts > 0 ? ` It restarted ${health.restarts} times.` : "";
    const exit = health.exitCode === null ? "" : ` Last exit code ${health.exitCode}.`;
    return [
      {
        id: `app:${cardId}`,
        area: "apps",
        severity: badge?.tone === "coral" ? "critical" : "warning",
        title: `${title(input.graph, cardId)}: ${healthText(health)}`,
        detail: `${badge?.text ?? "Stopped: no container of this app runs."}${restarts}${exit}`,
        cardId: cardId as CardId,
        target: cardTarget(cardId as CardId),
        fixes: [{ kind: "card" }, { kind: "releases" }],
      },
    ];
  });
}

function permissionIssues(input: HealthInput): Issue[] {
  const { graph, now } = input;
  const keys = Object.entries(input.cardAlerts).flatMap(([cardId, alerts]): Issue[] => {
    if (!graph.cards.has(cardId as CardId)) return [];
    const badge = alertBadge(alerts);
    return [
      {
        id: `keys:${cardId}`,
        area: "permissions",
        severity: badge.tone === "coral" ? "critical" : "warning",
        title: `${title(graph, cardId)}: ${badge.label}`,
        detail: badge.text,
        cardId: cardId as CardId,
        target: cardTarget(cardId as CardId),
        fixes: [{ kind: "card" }],
      },
    ];
  });
  const wires = [...graph.wires.values()].flatMap((wire): Issue[] => {
    const onCard = wire.targetKind === "card";
    const where = onCard
      ? title(graph, wire.targetId)
      : (graph.rooms.get(wire.targetId as RoomId)?.name ?? wire.targetId);
    const who = graph.members.get(wire.who)?.name ?? wire.who;
    const target = asTarget(wire);
    const cardId = onCard ? (wire.targetId as CardId) : null;
    const fixes: readonly Fix[] =
      cardId === null ? [{ kind: "room", roomId: wire.targetId as RoomId }] : [{ kind: "card" }];
    const exposed =
      wire.who === EVERYONE_MEMBER_ID &&
      (wire.endsAt === null || now < wire.endsAt) &&
      (wire.level !== "view" || (wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID));
    if (exposed)
      return [
        {
          id: `exposed:${wire.id}`,
          area: "permissions",
          severity: "critical",
          title: `Anyone on the internet holds ${wire.level} on ${where}`,
          detail: "A Wire of everyone gives more than view. Anyone, signed in or not, can act on it.",
          cardId,
          target,
          fixes,
        },
      ];
    if (wire.endsAt !== null && wire.endsAt > now && wire.endsAt - now <= ENDS_SOON_MS)
      return [
        {
          id: `ends:${wire.id}`,
          area: "permissions",
          severity: "warning",
          title: `${who}'s ${wire.level} on ${where} ends in ${hours(wire.endsAt - now)}`,
          detail: "Renew the Wire to keep access.",
          cardId,
          target,
          fixes,
        },
      ];
    return [];
  });
  return [...keys, ...wires];
}

/** The runtime flags of `plugins.list` that an install needs, with what breaks while one is off. */
const RUNTIME_NEEDS = [
  ["cloudflareApiConfigured", "Cloudflare API", "kitshn cannot publish DNS, Access apps or Workers."],
  ["storesConfigured", "Secret storage", "Cards cannot keep sealed secrets."],
  ["backupConfigured", "Backup storage", "Backups and restores of machine apps do not run."],
  ["githubAppConfigured", "GitHub App", "Repos cannot deploy from GitHub or get tokens."],
] as const;

function integrationIssues(input: HealthInput): Issue[] {
  const issues: Issue[] = [];
  if (input.pauseMode !== "off")
    issues.push({
      id: "pause",
      area: "integrations",
      severity: input.pauseMode === "lockdown" ? "critical" : "warning",
      title: input.pauseMode === "lockdown" ? "kitshn is in lockdown" : "kitshn is paused",
      detail:
        input.pauseMode === "lockdown"
          ? "Changes and new Asks stop, and public sites are closed until an owner resumes."
          : "Changes and new Asks stop until an owner resumes.",
      cardId: null,
      target: null,
      fixes: [],
    });
  if (input.diagnostics === null) return issues;
  const { plugins, problems } = input.diagnostics;
  for (const row of problems) {
    const retry =
      row.retryAt === null
        ? "Check the Cloudflare configuration."
        : "Next retry at " + when(row.retryAt) + ".";
    issues.push({
      id: JSON.stringify(["cloudflare", row.kind, row.key]),
      area: "integrations",
      severity: row.state === "error" ? "critical" : "warning",
      title: "Cloudflare " + row.kind + " · " + row.key,
      detail: [row.error, retry].filter(Boolean).join(" "),
      cardId: null,
      target: null,
      fixes: [{ kind: "settings" }],
    });
  }
  for (const [flag, name, effect] of RUNTIME_NEEDS)
    if (!plugins.runtime[flag])
      issues.push({
        id: `runtime:${flag}`,
        area: "integrations",
        severity: "warning",
        title: `${name} is not set up`,
        detail: effect,
        cardId: null,
        target: null,
        fixes: [{ kind: "settings" }],
      });
  if (!plugins.runtime.reconcileEnabled)
    issues.push({
      id: "runtime:reconcile",
      area: "integrations",
      severity: "warning",
      title: "Reconciliation is off",
      detail: "Changes on the map do not reach Cloudflare until it is on again.",
      cardId: null,
      target: null,
      fixes: [{ kind: "settings" }],
    });
  for (const plugin of plugins.edgePlugins)
    if (!plugin.enabled)
      issues.push({
        id: `plugin:${plugin.name}`,
        area: "integrations",
        severity: "warning",
        title: `The ${plugin.name} plugin is off`,
        detail: plugin.reason ?? "Its cards and ops do not work until it is on.",
        cardId: null,
        target: null,
        fixes: [{ kind: "settings" }],
      });
  for (const machine of plugins.machines)
    if (machine.connected && machine.protocol === "legacy")
      issues.push({
        id: `legacy:${machine.placeId}`,
        area: "integrations",
        severity: "warning",
        title: `${machine.name} runs an old daemon`,
        detail: `Version ${machine.version ?? "unknown"} speaks the legacy protocol. Upgrade it to get every v3 op.`,
        cardId: input.graph.cards.has(machine.placeId as CardId) ? (machine.placeId as CardId) : null,
        target: cardTarget(machine.placeId as CardId),
        fixes: [{ kind: "card" }],
      });
  return issues;
}

function actionIssues(input: HealthInput): Issue[] {
  const { graph } = input;
  /** The newest failure of each card and kind: one broken Action is one issue, however often it ran. */
  const seen = new Set<string>();
  const failed = input.failures
    .toSorted((a, b) => b.at - a.at)
    .flatMap((item): Issue[] => {
      if (item.kind !== "job" || item.cardId === null) return [];
      const job = item.job;
      if (job.kind !== "action" && job.kind !== "exec.run" && job.kind !== "backup") return [];
      const key = `${item.cardId} ${job.kind}`;
      if (seen.has(key)) return [];
      seen.add(key);
      const what = job.kind === "action" ? "An Action" : job.kind === "backup" ? "A backup" : "A command";
      return [
        {
          id: `job:${job.jobId}`,
          area: "actions",
          severity: job.kind === "backup" ? "critical" : "warning",
          title: `${what} ${job.state === "lost" ? "lost its machine" : "failed"} on ${title(graph, item.cardId)}`,
          detail:
            job.summary ??
            (job.exitCode === null ? "It ended with no exit code." : `It exited with ${job.exitCode}.`),
          cardId: item.cardId as CardId,
          target: cardTarget(item.cardId as CardId),
          fixes: [{ kind: "activity" }, { kind: "card" }],
        },
      ];
    });
  const runs = input.waitingRuns.map((run): Issue => ({
    id: `run:${run.cardId}:${run.runId}`,
    area: "actions",
    severity: "warning",
    title: `${run.actor}'s run waits at the preview gate`,
    detail: `“${run.title}” on ${title(graph, run.cardId)} runs only once someone allows it.`,
    cardId: run.cardId,
    target: cardTarget(run.cardId),
    fixes: [{ kind: "allow-run", runId: run.runId }],
  }));
  return [...failed, ...runs];
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1 };

/** Every issue, critical first, in the order of the areas. */
export function healthIssues(input: HealthInput): Issue[] {
  return [
    ...machineIssues(input),
    ...appIssues(input),
    ...permissionIssues(input),
    ...integrationIssues(input),
    ...actionIssues(input),
  ].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      HEALTH_AREAS.indexOf(a.area) - HEALTH_AREAS.indexOf(b.area),
  );
}
