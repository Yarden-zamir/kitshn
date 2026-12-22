// The Health view: what needs attention now, by area, each with who can fix it and the next step. It reads only what
// kitshn already reports: the map snapshot (card health, key alerts, live machines, pause), the machine and system diagnostics
// reads (owners only), the History feed of failed Actions and the pull request runs that wait at the preview gate.
// Each issue has a stable `kind` (`BUILT_IN_ISSUE_KINDS` of the core, or `<plugin>.<kind>`), which the viewer's mutes
// (`notify_mutes`) ignore globally or on one card: an ignored issue hides from the list, never from enforcement.
import {
  BUILT_IN_ISSUE_KINDS,
  EVERYONE_MEMBER_ID,
  ISSUE_KIND_PATTERN,
  asTarget,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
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
  opPatternCovers,
  parseIssueMuteKey,
  secretReadOp,
  workloadDriver,
  type Card,
  type CardAlerts,
  type CardHealth,
  type CardId,
  type CardIssue,
  type Graph,
  type MemberId,
  type PauseMode,
  type PlaceLive,
  type RoomId,
  type Target,
  type Wire,
} from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import type { UsageQuotaView, UsageSummary } from "@kitshn/core/usage";
import { getJson, isRecord } from "../lib/kernel.ts";
import { fetchWithAuthRedirect } from "../lib/op.ts";
import { when } from "../panels/load.tsx";
import type { HealthDiagnostics, Machine, WaitingRun } from "../panels/source.ts";
import { cardFace } from "../rooms/face.ts";
import { HEALTH_BADGES, alertBadge, healthText } from "../rooms/health.ts";
import { cardOpGate } from "../rooms/impact.ts";

export const HEALTH_AREAS = ["machines", "apps", "permissions", "integrations", "usage", "actions"] as const;
export type HealthArea = (typeof HEALTH_AREAS)[number];

export const AREA_LABEL: Readonly<Record<HealthArea, string>> = {
  machines: "Machines",
  apps: "Apps",
  permissions: "Permissions & keys",
  integrations: "Integrations",
  usage: "Free plan usage",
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
  | { readonly kind: "allow-run"; readonly runId: string }
  /** A managed account slot of the card needs its owner: the panel of the card holds Sign in. */
  | { readonly kind: "sign-in"; readonly slotId: string | null };

/** The words of each issue kind, for the ignored rules. A plugin kind reads as itself. */
const KIND_LABEL: Readonly<Record<string, string>> = {
  machine_offline: "Machine offline",
  machine_session: "Machine Session problem",
  machine_ssh: "Machine SSH not ready",
  machine_unguarded: "Unguarded Compose machine",
  app_health: "App unhealthy",
  key_expired: "Key expired or failing",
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
  "accounts.logged_out": "Account needs sign-in",
  "accounts.stale": "Account sign-in stale",
  "accounts.expiring": "Account sign-in expiring",
  "accounts.error": "Account sign-in failing",
  wire_public: "Public Wire above view",
  cloudflare_problem: "Cloudflare problem",
  runtime_unconfigured: "Integration not set up",
  reconcile_off: "Reconciliation off",
  edge_plugin_off: "Edge plugin off",
  daemon_legacy: "Old daemon",
  usage_quota: "Free plan limit near",
  usage_anomaly: "Unusual usage",
};

/** A plugin kind in words: `camera.storage_low` reads `storage low (camera)`. */
const pluginKindText = (kind: string) => {
  const dot = kind.indexOf(".");
  return dot < 0 ? kind : `${kind.slice(dot + 1).replace(/[_-]+/g, " ")} (${kind.slice(0, dot)})`;
};

export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? pluginKindText(kind);

/** Every kind that a Health issue can carry: the core registry, the local kinds, and `<plugin>.<kind>`. */
export const isIssueKind = (kind: string): boolean => ISSUE_KIND_PATTERN.test(kind);

/**
 * A kind that a Health issue carries: the core registry (`BUILT_IN_ISSUE_KINDS`) or `<plugin>.<kind>`.
 * A notification kind of the same mutes (`ask`, `job`, `machine`) is none, so the ignored list leaves it out.
 */
export const isHealthKind = (kind: string): boolean =>
  (BUILT_IN_ISSUE_KINDS as readonly string[]).includes(kind) ||
  (kind.includes(".") && ISSUE_KIND_PATTERN.test(kind));

export interface Issue {
  /** Stable across reloads, for React keys and tests. */
  readonly id: string;
  /** The type of the issue, which Ignore mutes: `BUILT_IN_ISSUE_KINDS` or `<plugin>.<kind>`. */
  readonly kind: string;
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
  /** The active `card-issue` rows (`accounts.*`, `<plugin>.<kind>`). Missing: the Worker sends none (before 4.6). */
  readonly cardIssues?: Readonly<Record<string, readonly CardIssue[]>> | undefined;
  readonly connections?: import("../rooms/source.ts").RoomsSnapshot["connections"];
  readonly liveMachines: Readonly<Record<string, PlaceLive>> | undefined;
  /** `GET /api/machines` for an owner; null for anyone else, who sees the machines of the map. */
  readonly machines: readonly Machine[] | null;
  readonly diagnostics: HealthDiagnostics | null;
  /** `GET /api/usage` for an owner; null or absent for anyone else. */
  readonly usage?: UsageSummary | null;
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
    kind: "machine_offline",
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
        kind: "app_health",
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
        kind: alerts.expired > 0 || alerts.failing > 0 ? "key_expired" : "key_expiring",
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
          kind: "wire_public",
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
          kind: "wire_expiring",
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
      kind: "pause_active",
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
      kind: "cloudflare_problem",
      area: "integrations",
      severity: row.state === "error" ? "critical" : "warning",
      title: "Cloudflare " + row.kind + " · " + row.key,
      detail: [row.error, row.attempts > 1 ? row.attempts + " attempts." : "", retry]
        .filter(Boolean)
        .join(" "),
      cardId: null,
      target: null,
      fixes: [{ kind: "settings" }],
    });
  }
  for (const [flag, name, effect] of RUNTIME_NEEDS)
    if (!plugins.runtime[flag])
      issues.push({
        id: `runtime:${flag}`,
        kind: "runtime_unconfigured",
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
      kind: "reconcile_off",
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
        kind: "edge_plugin_off",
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
        kind: "daemon_legacy",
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
          kind: job.kind === "action" ? "action_failing" : "job_failed",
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
    kind: "pr_waiting",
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

// ── Containment and proxies (K-701, K-818) ──────────────────────────────────

/** The cards that run on a machine. */
const cardsOn = (graph: Graph, placeId: CardId) =>
  [...graph.cards.values()].filter((card) => card.placeId === placeId);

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
  if (liveMachines === undefined) return [];
  return Object.entries(liveMachines).flatMap(([placeId, live]): Issue[] => {
    const place = graph.cards.get(placeId as CardId);
    if (place === undefined || !isMachineCard(place)) return [];
    const name = cardFace(place).title;
    const cards = cardsOn(graph, place.id);
    const compose = cards.filter((card) => workloadDriver(card) === "compose");
    const tools = cards.filter(isHostTool);
    const issue = (kind: string, severity: Severity, title: string, detail: string): Issue => ({
      id: `${kind}:${place.id}`,
      kind,
      area: "machines",
      severity,
      title,
      detail,
      cardId: place.id,
      target: cardTarget(place.id),
      fixes: [{ kind: "card" }],
    });
    const issues: Issue[] = [];
    const meshOn = live.mesh !== "off";
    const mixed = meshOn && compose.length > 0 && tools.length > 0 && live.uidCheck !== "enforced";
    if (mixed)
      issues.push(
        issue(
          "mixed_host_loopback",
          "warning",
          `${name} shares its loopback mesh between containers and host tools`,
          `${compose.length === 1 ? "A Compose app" : `${compose.length} Compose apps`} and ${tools.map((card) => cardFace(card).title).join(", ")} run here, and the mesh ${live.uidCheck === undefined ? "does not report an OS user check" : "does not block other OS users"}. Any of them can call the peers of this machine. Turn the loopback mesh off on the machine card, or run agents under their own OS user on Linux.`,
        ),
      );
    if (!mixed && live.mesh === "loopback" && live.uidCheck === "unsupported")
      issues.push(
        issue(
          "server_mesh_unchecked",
          "warning",
          `${name}'s loopback mesh does not check the OS user`,
          "Any local process, under any OS user, can call the peers of this machine through the mesh. Turn the loopback mesh off on the machine card if nothing here needs it.",
        ),
      );
    if (compose.length > 0 && live.composeGuard !== true)
      issues.push(
        issue(
          "machine_unguarded",
          "warning",
          `${name} runs Compose apps without the containment guard`,
          `Its daemon (${live.version}) does not check Compose files, so a deploy can mount host paths, use host devices or run privileged. Upgrade the daemon to 4.6 or later.`,
        ),
      );
    return issues;
  });
}

/** `PROXY_CALL_OP` of the proxy plugin. */
const PROXY_CALL = "proxy.call";

/** An active Wire of everyone that lets anyone call the proxy with no approval: it spends the key of the proxy. */
const spendsPublicly = (wire: Wire, now: number) =>
  wire.who === EVERYONE_MEMBER_ID &&
  isActive(wire, now) &&
  wire.asks === null &&
  (wire.level === "use" || wire.level === "control") &&
  (wire.ops === null || wire.ops.some((pattern) => opPatternCovers(pattern, PROXY_CALL)));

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
    const name = cardFace(proxy).title;
    const issues: Issue[] = [];
    const base = { cardId: proxy.id, target: cardTarget(proxy.id), fixes: [{ kind: "card" }] as const };
    const publicWire = effectiveWires(graph, cardTarget(proxy.id)).find((wire) => spendsPublicly(wire, now));
    if (publicWire !== undefined)
      issues.push({
        ...base,
        id: `public_proxy_spend:${proxy.id}`,
        kind: "public_proxy_spend",
        area: "permissions",
        severity: "critical",
        title: `Anyone on the internet can spend ${name}`,
        detail: `A Wire of everyone${publicWire.targetKind === "room" ? " on its Room" : ""} lets any caller, signed in or not, send requests with this proxy's key. Remove the Wire, or give callers a Wire of their own or an issued proxy token.`,
      });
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
    if (readers.length > 0 || backends.length > 0)
      issues.push({
        ...base,
        id: `proxy_backend_bypass:${proxy.id}`,
        kind: "proxy_backend_bypass",
        area: "permissions",
        severity: "warning",
        title: `${name} can be bypassed`,
        detail: [
          readers.length > 0
            ? `${readers.map((leaf) => leaf.name).join(", ")} can read the proxy's key directly, so the apps there can call the upstream without the proxy's rules.`
            : null,
          backends.length > 0
            ? `Its upstream ${upstream} is ${backends.map((card) => cardFace(card).title).join(", ")}, which callers also reach directly.`
            : null,
          "Keep the key on a vault that only the proxy reads, and reach the upstream only through the proxy.",
        ]
          .filter((part) => part !== null)
          .join(" "),
      });
    return issues;
  });
}

// ── Reported card issues (`card-issue`) ─────────────────────────────────────

/** The label of an account slot from the `accounts` config of its card, or the slot id. */
function slotLabel(card: Card, slotId: string | null | undefined): string {
  if (slotId === null || slotId === undefined) return "An account";
  const slots = capabilityConfig(card, "accounts")?.["slots"];
  const slot = Array.isArray(slots)
    ? slots.find((each) => isRecord(each) && each.id === slotId && typeof each.label === "string")
    : undefined;
  return isRecord(slot) && typeof slot.label === "string" ? slot.label : slotId;
}

const days = (ms: number) => Math.max(1, Math.round(ms / (24 * 60 * 60_000)));

function reportedIssues(input: HealthInput): Issue[] {
  const { graph, now } = input;
  return Object.entries(input.cardIssues ?? {}).flatMap(([cardId, reported]): Issue[] => {
    const card = graph.cards.get(cardId as CardId);
    if (card === undefined) return [];
    const name = cardFace(card).title;
    return reported.flatMap((each): Issue[] => {
      if (!isIssueKind(each.kind)) return [];
      const slot = each.slotId ?? null;
      const account = each.kind.startsWith("accounts.");
      const who = slotLabel(card, slot);
      const reportedDetail = each.detail ?? null;
      const titles: Readonly<Record<string, string>> = {
        "accounts.logged_out": `${who} on ${name} needs sign-in`,
        "accounts.stale": `${who} on ${name} has not refreshed since ${when(each.since)}`,
        "accounts.expiring":
          each.expiresAt === null || each.expiresAt === undefined
            ? `${who} on ${name}: its sign-in expires soon`
            : `${who} on ${name}: its sign-in expires in ${days(each.expiresAt - now)}d`,
        "accounts.error": `${who} on ${name} cannot refresh its sign-in`,
      };
      const details: Readonly<Record<string, string>> = {
        "accounts.logged_out": "Apps that use this account fail until someone with control signs in again.",
        "accounts.stale":
          "The machine did not refresh this login in time. Sign in again to be sure it works.",
        "accounts.expiring": "Sign in again before it expires, so the apps that use it keep working.",
        "accounts.error": "The machine reports an error while it refreshes this login.",
      };
      return [
        {
          id: `card-issue:${card.id}:${each.kind}:${slot ?? ""}`,
          kind: each.kind,
          area: account ? "permissions" : "apps",
          severity: each.severity,
          title: titles[each.kind] ?? `${name}: ${kindLabel(each.kind)}`,
          detail:
            [details[each.kind], reportedDetail]
              .filter((part) => part !== undefined && part !== null)
              .join(" ") || `Reported by the ${each.kind.split(".")[0]} plugin.`,
          cardId: card.id,
          target: cardTarget(card.id),
          fixes:
            account && each.kind !== "accounts.error"
              ? [{ kind: "sign-in", slotId: slot }]
              : [{ kind: "card" }],
        },
      ];
    });
  });
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1 };

/** Every issue, critical first, in the order of the areas. */
const count = (value: number) => Math.round(value).toLocaleString("en-US");

/** A quota amount in its unit: requests and rows as counts, duration in GB-s, storage in GB. */
export function usageAmount(quota: Pick<UsageQuotaView, "unit">, value: number): string {
  if (quota.unit === "bytes") return `${(value / 1e9).toFixed(2)} GB`;
  if (quota.unit === "GB-s") return `${count(value)} GB-s`;
  return count(value);
}

/**
 * The free-plan quotas at 90% or more (critical: Cloudflare stops serving at 100%) and the anomalies that the Worker
 * flagged (warnings). 80% shows on its bar only. An anomaly names its card when the map holds it.
 */
function usageIssues(input: HealthInput): Issue[] {
  const usage = input.usage;
  if (!usage) return [];
  const quotas = usage.quotas.flatMap((quota): Issue[] =>
    quota.used === null || quota.tier < 90
      ? []
      : [
          {
            id: `usage:${quota.key}`,
            kind: "usage_quota",
            area: "usage",
            severity: "critical",
            title:
              quota.tier === 100
                ? `${quota.label}: free plan limit reached`
                : `${quota.label} at ${quota.percent}% of the free plan`,
            detail: `${usageAmount(quota, quota.used)} of ${usageAmount(quota, quota.limit)}${quota.daily ? " today (UTC). It resets at 00:00 UTC." : "."}${quota.source === "local" ? " Counted by kitshn itself, so the account may use more." : ""}`,
            cardId: null,
            target: null,
            fixes: [],
          },
        ],
  );
  const anomalies = usage.anomalies.map((anomaly): Issue => {
    const cardId =
      anomaly.culprit?.kind === "card" && input.graph.cards.has(anomaly.culprit.id as CardId)
        ? (anomaly.culprit.id as CardId)
        : null;
    const quota = usage.quotas.find((each) => each.key === anomaly.metric);
    const who =
      cardId !== null
        ? ` from ${title(input.graph, cardId)}`
        : anomaly.culprit?.kind === "op"
          ? ` from ${anomaly.culprit.id}`
          : "";
    return {
      id: `usage-anomaly:${anomaly.id}`,
      kind: "usage_anomaly",
      area: "usage",
      severity: "warning",
      title: `${anomaly.kind === "spike" ? "Usage spike" : "Runaway usage"}: ${quota?.label ?? anomaly.metric}${who}`,
      detail: anomaly.reason,
      cardId,
      target: cardId === null ? null : cardTarget(cardId),
      fixes: cardId === null ? [] : [{ kind: "card" }],
    };
  });
  return [...quotas, ...anomalies];
}

export function healthIssues(input: HealthInput): Issue[] {
  return [
    ...machineIssues(input),
    ...containmentIssues(input),
    ...appIssues(input),
    ...permissionIssues(input),
    ...proxyIssues(input),
    ...reportedIssues(input),
    ...integrationIssues(input),
    ...usageIssues(input),
    ...actionIssues(input),
  ].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      HEALTH_AREAS.indexOf(a.area) - HEALTH_AREAS.indexOf(b.area),
  );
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
