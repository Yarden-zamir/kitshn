import type { ChangeSummary } from "@kitshn/core/history";
import { noesFor } from "./noes.ts";
import { decodeError, ingressHosts, quietUntil } from "../reconcile/engine.ts";
import { readiness } from "./readiness.ts";
// Read-only kernel plugins for agents and Settings, available over both /op and /mcp.
import {
  cardHostnames,
  EVERYONE_MEMBER_ID,
  canCheckRoute,
  visibleConnection,
  type UpdateWait,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  LEVELS,
  canUsePasskey,
  callerLeaves,
  cardTarget,
  childrenOf,
  effectiveAudience,
  everyoneViews,
  inheritanceChain,
  kernelOps,
  opNames,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type Member,
  type MemberId,
  type WireRequirement,
  type Room,
  type Target,
  type Wire,
  cardLook,
  runtimeConfig,
  hasFullControl,
  capabilityRecord,
  isMachineCard,
  machinePlace,
  workloadIngress,
  READS,
  isGuest,
  PROBLEM_EFFECTS,
  unknownEffect,
  type ProblemEffect,
  decides,
  details,
  said,
  AT_PAGE,
  type OpError,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { ROW_RULES } from "@kitshn/core/active-site";
import { Schema, Struct } from "effect";
import { acceptProblem } from "@kitshn/core/attest";
import {
  AskSummary,
  CardStatusView,
  CardView,
  CfObjectView,
  Diagnostics,
  EdgePlugin,
  JobView,
  MachineInfo,
  PluginsList,
  PolicyFields,
  RoomView,
  StateSummary,
  OwnRequests,
  WireView,
} from "../shared/reads.ts";
import type { PolicyMap } from "../sharing/map.ts";
import { sampleSql } from "../db/cost.ts";
import { mayPublish } from "./content.ts";
import { siteHeads } from "./release-store.ts";
import { ADMIN_PEOPLE_NAME } from "../reconcile/admin.ts";
import { FRESH_PASSKEY_NAME } from "../reconcile/plan.ts";
import type { Wait } from "../reconcile/waits.ts";
import { cfWaits } from "./cloudflare.ts";
import * as store from "../db/store.ts";
import {
  CardIdSchema,
  PluginError,
  callOp,
  type OpContext,
  type Plugin,
  type PluginOff,
} from "../plugins/contract.ts";
import type { Registry } from "../plugins/registry.ts";
import { readsAsk, grantOrigin, askView, pendingAsks } from "./asks.ts";
import { answerableAsks, callerAsks } from "./ask-state.ts";
import type { MachineReport } from "./connect.ts";
import { cardTitle, combinedRequirements, loadGraph, nameOf, wholeGraph } from "./graph.ts";
import { claimedHostnames, daemonTunnels } from "./hosts.ts";
import { validReport } from "./plugin-capabilities.ts";
import { ACCESS_KIND } from "./kinds.ts";
import { type Caller, pauseModeOf } from "./op.ts";
import type { LocalCall } from "./operation-references.ts";
import { approvedWorker } from "./takeover.ts";
import { SHOWN_JOB, jobReader, shownJobArgs } from "./job-view.ts";
import type { CloudflarePlan } from "@kitshn/core/usage";
import { setPlan } from "./cloudflare-plan.ts";
import { setHistory } from "./history-kept.ts";
import { changeRows } from "./parity.ts";
import { showsRepos, type RepoDefaults } from "./repo-settings.ts";
import { READ_MAP, holdsTopRoom, seenMap, shownCard } from "./state.ts";
import { MCP_ROWS } from "../reconcile/mcp-oauth.ts";
import { shownGraph, shownText } from "./shown-members.ts";
import { visibleDescendants } from "./descendants.ts";
import { accessAudience, previewWire } from "./wire-preview.ts";

/** What kitshn knows of its own deployment that no plugin or hook tells. */
export interface Deployment {
  readonly version: string;
  /** The id that Cloudflare gave this version of the Worker. Each upload and each changed secret makes a new one. */
  readonly id?: string;
  /** When somebody made the commit of this version, in seconds. 0: a build that does not say so. */
  readonly at?: number;
  readonly host: string;
  readonly zone: string | null;
}

/** Everything the introspection ops read, from the Durable Object. */
export interface IntrospectSource {
  readonly inspectRelease?: import("./release.ts").InspectRelease;
  readonly repos?: () => RepoDefaults;
  /** A push to every owner. */
  readonly tellOwners?: (memberId: MemberId, did: string) => void;
  readonly settingChanged?: (memberId: MemberId, summary: ChangeSummary) => void;
  readonly planChanged?: (memberId: MemberId, plan: CloudflarePlan) => void;
  readonly sql: SqlStorage;
  /** The edge registry, which holds these plugins too, so it is read on each call. */
  readonly registry: () => Registry;
  readonly off: () => readonly PluginOff[];
  readonly machine: (placeId: CardId) => MachineReport;
  /** Why the update of a machine waits, as a viewer may know it. */
  readonly update?: (graph: Graph, viewer: MemberId, placeId: CardId, now: number) => UpdateWait | undefined;
  readonly deployment: () => Deployment | null;
  /** Why kitshn would refuse a change of the map now, or null (`refusalOf`). */
  readonly refusal: (
    caller: Pick<Caller, "memberId" | "passkey">,
    call: LocalCall,
    approved: boolean,
  ) => Promise<OpError | null>;
  /** The map with the shares that need several approvals, while combined approvals are on. */
  readonly map?: (viewer: MemberId, now: number) => PolicyMap | undefined;
  /** The open requests that combined approvals keep (`openRequests`). */
  readonly requests?: (viewer: MemberId) => Promise<Requests>;
  readonly flags: () => {
    readonly reconcileEnabled: boolean;
    readonly daemonUpgradeEnabled: boolean;
    readonly backupConfigured: boolean;
    readonly cloudflareApiConfigured: boolean;
  };
}

// ── plugins.list ────────────────────────────────────────────────────────────

/** The kernel gates every graph op at `control`; an Ask op is gated by its Ask record (rule.ts `GraphGatedOp`). */
const kernelOpLevel = (name: string) => (name.startsWith("ask.") ? null : "control");

/**
 * The ops of a machine report that a caller can run. A daemon that connected before a Worker deploy can still hold
 * an op of a mode that this Worker no longer serves (protocol 3 had `stream`), and one such op must not fail every
 * read of the map. It goes away when that daemon updates.
 */
export const servableOps = <Op extends { readonly mode: string }>(ops: readonly Op[]) =>
  ops.filter(
    (op): op is Op & { readonly mode: "call" | "session" } => op.mode === "call" || op.mode === "session",
  );

/** The drop accepts of a reported plugin that are its own (`acceptProblem`); a forged one goes, the rest stay. */
export const ownAccepts = (plugin: MachineReport["plugins"][number]) =>
  (plugin.accepts ?? []).filter((accept) => acceptProblem(plugin.plugin, plugin.ops, accept) === null);

function machineInfo(card: Card, report: MachineReport, checkAllowed: boolean): typeof MachineInfo.Type {
  return {
    placeId: card.id,
    name: cardTitle(card),
    ...(report.connection ? { connection: visibleConnection(report.connection, checkAllowed) } : {}),
    connected: report.protocol !== "offline",
    protocol: report.protocol,
    version: report.version,
    os: report.os,
    plugins: report.plugins.filter(validReport).map((plugin) => ({
      name: plugin.plugin,
      version: plugin.version,
      scope: plugin.external ? "external" : "builtin",
      ...(plugin.external && plugin.presentation !== undefined ? { presentation: plugin.presentation } : {}),
      ops: servableOps(plugin.ops).map(({ name, level, mode }) => ({ name, level, mode })),
      ...(plugin.accepts === undefined ? {} : { accepts: ownAccepts(plugin) }),
    })),
  };
}

export function listPlugins(
  source: IntrospectSource,
  graph: Graph,
  viewer: MemberId,
  now: number,
): PluginsList {
  const registry = source.registry();
  const kernel: typeof EdgePlugin.Type = {
    name: "kernel",
    scope: "edge",
    enabled: true,
    looks: ["place", "zone"],
    ops: opNames.map((name) => ({ name, level: kernelOpLevel(name), mode: "call" })),
  };
  const edgePlugins = [...registry.plugins.values()].map((plugin): typeof EdgePlugin.Type => ({
    name: plugin.kind,
    scope: "edge",
    enabled: true,
    looks: plugin.looks,
    ops: plugin.ops,
  }));
  const off = source.off().map((slot): typeof EdgePlugin.Type => ({
    name: slot.kind,
    scope: "edge",
    enabled: false,
    reason: slot.off,
    looks: [],
    ops: [],
  }));
  const machines = [...graph.cards.values()]
    .filter((card) => isMachineCard(card))
    .map((card) => machineInfo(card, source.machine(card.id), canCheckRoute(graph, viewer, card.id, now)));
  const deployment = source.deployment();
  return {
    edgePlugins: [kernel, ...edgePlugins, ...off],
    machines,
    runtime: {
      version: deployment?.version ?? null,
      host: deployment?.host ?? null,
      zone: deployment?.zone ?? null,
      ...source.flags(),
      storesConfigured: registry.plugins.has("stores"),
      githubAppConfigured: registry.plugins.has("github"),
      connectedMachines: machines.filter((machine) => machine.connected).length,
      totalMachines: machines.length,
    },
  };
}

// ── state.read ──────────────────────────────────────────────────────────────

const wireView = (graph: Graph, wire: Wire, map?: PolicyMap): typeof WireView.Type => ({
  ...map?.conditions(wire.id),
  id: wire.id,
  targetKind: wire.targetKind,
  targetId: wire.targetId,
  who: wire.who,
  whoName: nameOf(graph, wire.who),
  level: wire.level,
  ops: wire.ops,
  needsPasskey: wire.needsPasskey,
  asks: wire.asks,
  ...(wire.self === false && { self: false as const }),
  endsAt: wire.endsAt,
});

/** The card status from the `summarize` of the plugin of its look, else the `status` of its runtime config (imported v2 cards). */
function cardStatus(registry: Registry, card: Card): typeof CardStatusView.Type | null {
  const definition = registry.looks.get(cardLook(card))?.card;
  if (definition?.summarize !== undefined) {
    try {
      return definition.summarize(card);
    } catch (error) {
      // One broken config must not hide the rest of the map from a diagnosis, so it is reported, not thrown.
      return {
        status: "unknown",
        facts: [],
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const status = runtimeConfig(card)?.["status"];
  return typeof status === "string" ? { status, facts: [] } : null;
}

interface Scope {
  readonly map?: PolicyMap;
  readonly heads?: ReturnType<typeof siteHeads>;
  /** The Cards whose workload waits for its reconciler. */
  readonly unapplied?: ReadonlyMap<string, "waiting" | "failed">;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly admin: boolean;
  readonly now: number;
  /** The Wires that the caller may see, by target key. */
  readonly wires: ReadonlyMap<string, readonly Wire[]>;
  /** The cards that the caller may see. */
  readonly cards: ReadonlySet<string>;
  /** Shows the setting of the repository that counts (`showsRepos`). */
  readonly repo?: (card: Card) => Card;
}

/** What the caller of `op` sees: the whole map when its Wire on the top Room covers that op, else what it reaches. */
function scopeOf(graph: Graph, viewer: MemberId, op: string, now: number, map?: PolicyMap) {
  const admin = holdsTopRoom(graph, viewer, op, now);
  const visible = map?.visible ?? seenMap(graph, viewer, op, now);
  const wires = new Map<string, Wire[]>();
  for (const wire of visible.wires) wires.set(targetKey(wire), [...(wires.get(targetKey(wire)) ?? []), wire]);
  const cards = new Set(visible.cards.map((card) => card.id));
  return {
    visible,
    scope: {
      graph: shownGraph(graph, viewer, now),
      viewer,
      admin,
      now,
      wires,
      cards,
      ...(map && { map }),
    } satisfies Scope,
  };
}

/** Whether the caller controls the target in full (no op list, no Ask): then it sees every grant on it. */
const controls = (scope: Scope, target: Target) =>
  scope.admin ||
  effectiveAudience(scope.graph, target, scope.now).grants.some(
    (grant) =>
      callerLeaves(scope.graph, scope.viewer).has(grant.leafId) &&
      hasFullControl(grant) &&
      grant.asks === null,
  );

function cardView(
  registry: Registry,
  scope: Scope,
  card: Card,
  pauseMode: StateSummary["pauseMode"] = "off",
): typeof CardView.Type {
  const target = cardTarget(card.id);
  const audience = effectiveAudience(scope.map?.display ?? scope.graph, target, scope.now);
  const all = controls(scope, target);
  const head = scope.heads?.get(card.id);
  const connecting = scope.unapplied?.get(card.id);
  return {
    id: card.id,
    name: cardTitle(card),
    icon: card.icon,
    notes: card.notes,
    look: cardLook(card),
    roomId: card.roomId,
    placeId: card.placeId,
    // The name of a version starts with its time. `detached` (`changes.ts`) is none.
    ...(head && /^\d/.test(head) && card.placeId === PLACE_EDGE_ID ? { release: head } : {}),
    ...(connecting && cardHostnames(card).length > 0 ? { connecting } : {}),
    ...(head === ""
      ? {
          empty: mayPublish(scope.map?.display ?? scope.graph, scope.viewer, card.id, scope.now)
            ? ("publish" as const)
            : ("view" as const),
        }
      : {}),
    ...(card.capabilities.workload && machinePlace(card)
      ? { ingress: workloadIngress(scope.graph, card) }
      : {}),
    publicView: scope.map
      ? scope.map.projection.access(card.id, scope.now, pauseMode).bypass
      : everyoneViews(audience),
    capabilities: capabilityRecord(
      (scope.repo ?? ((each) => each))(
        scope.admin ? card : shownCard(scope.graph, scope.viewer, card, scope.now, scope.cards),
      ),
    ),
    links: card.links,
    tags: card.tags,
    status: cardStatus(registry, card),
    wires: (scope.wires.get(targetKey(target)) ?? []).map((wire) => wireView(scope.graph, wire, scope.map)),
    grants: audience.grants
      .filter((grant) => {
        if (!scope.map || scope.admin)
          return all || callerLeaves(scope.graph, scope.viewer).has(grant.leafId);
        const { source, leafId } = grant;
        return (
          (leafId === scope.viewer || leafId === source.who) &&
          scope.wires.get(targetKey(source.on))?.some((w) => w.id === source.wireId)
        );
      })
      .map((grant) => ({
        ...scope.map?.conditions(grant.source.wireId),
        leafId: grant.leafId,
        name: nameOf(scope.graph, grant.leafId),
        verifier: grant.verifier,
        level: grant.level,
        ops: grant.ops,
        needsPasskey: grant.needsPasskey,
        asks: grant.asks,
        ...(grant.self === false && { self: false as const }),
        endsAt: grant.endsAt,
        wireId: grant.source.wireId,
        on: targetKey(grant.source.on),
      })),
  };
}

const roomWires = (scope: Scope, room: Room) =>
  (scope.wires.get(targetKey(roomTarget(room.id))) ?? []).map((wire) =>
    wireView(scope.graph, wire, scope.map),
  );

const roomView = (scope: Scope, room: Room): typeof RoomView.Type => ({
  id: room.id,
  name: room.name,
  parentRoomId: room.parentRoomId,
  publicView: everyoneViews(effectiveAudience(scope.graph, roomTarget(room.id), scope.now)),
  wires: roomWires(scope, room),
});

type Requests = { readonly mine: StateSummary["myAsks"]; readonly toAnswer: StateSummary["asksToAnswer"] };
const askSummary = (ask: store.Ask, graph: Graph, now: number, viewer: MemberId): typeof AskSummary.Type => {
  const view = askView(ask, graph, now, { viewer });
  return {
    id: view.id,
    callerName: view.callerName,
    approverName: view.approverName,
    op: view.op,
    text: view.text,
    effects: view.effects,
    cardId: view.cardId,
    roomId: view.roomId,
    intent: view.intent,
    createdAt: view.createdAt,
    expiresAt: view.expiresAt,
  };
};

export function readStateSummary(
  source: Pick<IntrospectSource, "repos" | "sql" | "registry" | "deployment" | "machine" | "update">,
  graph: Graph,
  viewer: MemberId,
  now: number,
  map?: PolicyMap,
  /** What the old requests go by, which know no share with several approvals. */
  asking = graph,
  requests: Requests = { mine: [], toAnswer: [] },
): StateSummary {
  const registry = source.registry();
  const { visible, scope } = scopeOf(graph, viewer, READ_MAP, now, map);
  const pauseMode = pauseModeOf(source.sql);
  const heads = siteHeads(source.sql);
  // Only what waits is in this index, so the cards that are connected cost nothing.
  const unapplied = new Map(
    store
      .pendingCapabilitySync(source.sql)
      .filter(({ capability }) => capability === "workload")
      .map(({ cardId, error }) => {
        const card = graph.cards.get(cardId);
        // One object that fails keeps every card waiting, so the error of the row does not say whose it is.
        const failed = error !== null && card && store.cfObjectFails(source.sql, cardId, cardHostnames(card));
        return [cardId, failed ? ("failed" as const) : ("waiting" as const)];
      }),
  );
  const repo = showsRepos(
    () => graph.cards.values(),
    source.repos?.() ?? { previewTrust: "same-repo", entries: [] },
  );
  const noes = noesFor(source.sql, graph, viewer, visible.members, now);
  return {
    ...(noes.length > 0 ? { noes } : {}),
    viewer: { memberId: viewer, name: nameOf(graph, viewer) },
    admin: scope.admin,
    zone: source.deployment()?.zone || null,
    pauseMode,
    rooms: visible.rooms.map((room) => roomView(scope, room)),
    cards: visible.cards.map((card) =>
      cardView(registry, { ...scope, heads, unapplied, repo }, card, pauseMode),
    ),
    places: visible.cards
      .filter((card) => isMachineCard(card))
      .map((card) => {
        const checkAllowed = canCheckRoute(graph, viewer, card.id, now);
        const machine = machineInfo(card, source.machine(card.id), checkAllowed);
        const update = source.update?.(graph, viewer, card.id, now);
        return {
          ...machine,
          ...(update && machine.connection ? { connection: { ...machine.connection, update } } : {}),
          checkAllowed,
        };
      }),
    members: visible.members.map((member) => ({
      id: member.id,
      kind: member.kind,
      name: member.name,
      verifier: member.kind === "leaf" ? member.verifier : null,
      // An address that this reader may not see (`shownMembers`).
      externalId: member.kind === "leaf" && member.externalId !== "" ? member.externalId : null,
      memberIds: [...childrenOf(member)],
      managedBy: member.kind === "set" ? (member.managedBy ?? null) : null,
      ...(isGuest(member) ? { guest: true as const } : {}),
    })),
    asksToAnswer: [
      ...answerableAsks(source.sql, asking, viewer, now).map((ask) => askSummary(ask, graph, now, viewer)),
      ...requests.toAnswer,
    ],
    myAsks: [
      ...callerAsks(source.sql, asking, viewer, now).map((ask) => askSummary(ask, graph, now, viewer)),
      ...requests.mine,
    ],
  };
}

// ── state.access ────────────────────────────────────────────────────────────

// The review of the map previews a share with conditions of its own.
const [roomWire, cardWire] = kernelOps["wire.set"].input.members;
const WireSet = Schema.Union([roomWire, cardWire]);
const WireDelete = kernelOps["wire.delete"].input;
// A Wire that is there can ask the person at the page, although `wire.set` writes none.
const stored = {
  id: WireDelete.fields.wireId,
  asks: Schema.Union([Schema.Literal(AT_PAGE), roomWire.fields.asks]),
};
const WireRecord = Schema.Union([
  Schema.Struct({ ...Struct.omit(roomWire.fields, ["wireId"]), ...stored }),
  Schema.Struct({ ...Struct.omit(cardWire.fields, ["wireId"]), ...stored }),
]);
const RoomIdSchema = kernelOps["room.delete"].input.fields.roomId;
/** Somebody whom the map does not show. `externalId`: null when this reader may not see the address. */
const PersonView = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["leaf", "identity", "set"]),
  name: Schema.String,
  verifier: Schema.NullOr(Schema.String),
  externalId: Schema.NullOr(Schema.String),
});
const personView = (member: Member) => ({
  id: member.id,
  kind: member.kind,
  name: member.name,
  verifier: member.kind === "leaf" ? member.verifier : null,
  externalId: member.kind === "leaf" && member.externalId !== "" ? member.externalId : null,
});
/** Also what a passkey of this login opened here (`sharing/proved.ts`). Without it the answer is that of the map. */
const proved = { proved: Schema.optionalKey(Schema.Literal(true)) };
const AccessInput = Schema.Union([
  Schema.Struct({ _passive: Schema.Literal(true), roomId: RoomIdSchema, ...proved }),
  Schema.Struct({ _passive: Schema.Literal(true), cardId: CardIdSchema, ...proved }),
  Schema.Struct({
    _passive: Schema.Literal(true),
    call: Schema.Union([
      Schema.Struct({ op: Schema.Literal("wire.set"), input: WireSet }),
      Schema.Struct({ op: Schema.Literal("wire.delete"), input: WireDelete }),
    ]),
    expectedWire: Schema.optionalKey(WireRecord),
  }),
]);

const TargetView = Schema.Struct({ targetKind: WireView.fields.targetKind, targetId: Schema.String });
const RowRule = Schema.Literals(ROW_RULES);
const Audience = Schema.Struct({
  grants: Schema.Array(
    Schema.Struct({
      ...Struct.omit(WireView.fields, ["id", "targetKind", "targetId", "whoName"]),
      leafId: Schema.String,
      on: TargetView,
      wireId: Schema.NullOr(Schema.String),
      inherited: Schema.Boolean,
    }),
  ),
  site: Schema.NullOr(
    Schema.Struct({
      public: Schema.Boolean,
      /** The Site admits each verified login, with or without a Member (`access/signed-in`). */
      anyLogin: Schema.optionalKey(Schema.Literal(true)),
      plainLogin: Schema.Array(Schema.String),
      passkeyLogin: Schema.Array(Schema.String),
      queries: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            level: Schema.Literals(LEVELS),
            publicRead: Schema.Boolean,
          }),
        ),
      ),
      collections: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          rules: Schema.Struct({ read: RowRule, create: RowRule, update: RowRule, delete: RowRule }),
          publicRead: Schema.Boolean,
        }),
      ),
    }),
  ),
});
const accessScope = {
  caller: Schema.String,
  partial: Schema.Boolean,
  /** Which map this answer read, for a person's login. `sharing/snapshot` names it too, so a page can compare the two. */
  revision: Schema.optionalKey(Schema.String),
};
const impact = {
  impactId: Schema.String,
  approvalId: Schema.optionalKey(Schema.String),
  ...accessScope,
  previous: Schema.NullOr(WireRecord),
  proposed: Schema.NullOr(WireSet),
  effects: Schema.Array(Schema.String),
  pendingProposals: Schema.NullOr(Schema.Array(Schema.String)),
  targets: Schema.Array(Schema.Struct({ target: TargetView, current: Audience, resulting: Audience })),
};
const approvalFields = {
  kind: Schema.Literal("approval"),
  approverId: Schema.String,
  oneUse: Schema.Boolean,
  approverNeedsPasskey: Schema.Boolean,
};
const directFields = { kind: Schema.Literal("direct") };
const ListedWire = Schema.Union([
  Schema.Struct({ ...WireRecord.members[0].fields, self: OwnRequests, ...PolicyFields }),
  Schema.Struct({ ...WireRecord.members[1].fields, self: OwnRequests, ...PolicyFields }),
]);
const lookup = {
  ...accessScope,
  name: Schema.String,
  directWiresComplete: Schema.Boolean,
  wires: Schema.Array(ListedWire),
  inheritedWires: Schema.Array(ListedWire),
  ...Audience.fields,
  canInvite: Schema.Boolean,
  canRemove: Schema.Boolean,
  canEnroll: Schema.Boolean,
  /** A passkey of this person shows more shares here. */
  passkeyShows: Schema.optionalKey(Schema.Literal(true)),
  /** The people of these shares whom the map does not show. */
  people: Schema.optionalKey(Schema.Array(PersonView)),
  /** How long the passkey still counts. A page forgets them then. */
  peopleForMs: Schema.optionalKey(Schema.Number),
};
const AccessResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("card"), ...lookup, cardId: CardIdSchema }),
  Schema.Struct({
    kind: Schema.Literal("room"),
    ...lookup,
    roomId: RoomIdSchema,
    descendants: Schema.Array(Schema.Struct({ target: TargetView, ...Audience.fields })),
  }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), ...accessScope }),
  Schema.Struct({
    kind: Schema.Literal("blocked"),
    ...accessScope,
    reason: Schema.Literals([
      "paused",
      "missing-access",
      "above-caller",
      "no-approver",
      "invalid-wire",
      "invalid-approver",
      "invalid-expiry",
      "stale",
      "owner-lockout",
      "caller-proof",
    ]),
  }),
  Schema.Struct({ ...directFields, ...impact }),
  Schema.Struct({ ...approvalFields, ...impact }),
  Schema.Struct({
    kind: Schema.Literal("caller-proof"),
    afterProof: Schema.Union([Schema.Struct(directFields), Schema.Struct(approvalFields)]),
    ...impact,
  }),
]);

/** Each Member who approves by this share, as an answer lists it. */
const askedBy = (listed: {
  readonly asks: string | null;
  readonly requirements?:
    | readonly (
        | { readonly kind: "approval"; readonly memberId: string }
        | { readonly kind: Exclude<WireRequirement["kind"], "approval"> }
      )[]
    | undefined;
}): string[] => [
  ...(listed.asks === null ? [] : [listed.asks]),
  ...(listed.requirements ?? []).flatMap((row) => (row.kind === "approval" ? [row.memberId] : [])),
];
export function policyAccess(
  sql: SqlStorage,
  caller: OpContext["caller"],
  now: number,
  input: unknown,
  {
    map,
    waits,
    before,
    until = null,
  }: {
    readonly map: PolicyMap;
    readonly waits: boolean;
    readonly before: PolicyMap;
    readonly until?: number | null;
  },
) {
  let decoded;
  try {
    decoded = Schema.decodeUnknownSync(AccessInput, { onExcessProperty: "error" })(input);
  } catch (error) {
    throw new PluginError("invalid", error instanceof Error ? error.message : String(error));
  }
  const read = readAccess(sql, { caller, now, body: null }, decoded, map);
  if (read.kind !== "card" && read.kind !== "room") return read;
  if (waits) return { ...read, passkeyShows: true as const };
  if (map === before) return read;
  const known = new Set(before.visible.members.map(({ id }) => id));
  const named = new Set<string>([
    ...[...read.wires, ...read.inheritedWires].flatMap((wire) => [wire.who, ...askedBy(wire)]),
    ...[read, ...(read.kind === "room" ? read.descendants : [])].flatMap(({ grants }) =>
      grants.flatMap((grant) => [grant.leafId, grant.who, ...askedBy(grant)]),
    ),
  ]);
  const people = map.visible.members.filter(({ id }) => named.has(id) && !known.has(id));
  return { ...read, people: people.map(personView), ...(until === null ? {} : { peopleForMs: until - now }) };
}

function readAccess(
  sql: SqlStorage,
  { caller, now }: OpContext,
  input: typeof AccessInput.Type,
  map?: PolicyMap,
): typeof AccessResult.Type {
  const graph = map?.authority ?? wholeGraph(sql);
  const { memberId, preview, passkey = false } = caller;
  const identity = { caller: memberId, partial: !holdsTopRoom(graph, memberId, READ_MAP, now) };
  const unavailable = { kind: "unavailable", ...identity } as const;
  const viewer = graph.members.get(memberId);
  if (preview || memberId === EVERYONE_MEMBER_ID || viewer?.kind !== "leaf") return unavailable;
  // Passive dispatch excludes plugin and Site-button callers before invoking this handler.
  const context = { memberId, preview, passkey, plugin: null, now, pauseMode: pauseModeOf(sql) };
  if ("call" in input) {
    // A legacy preview cannot express the conditions or review binding of a sharing edit.
    if (map) return unavailable;
    const result = previewWire(graph, input.call, {
      ...context,
      pending: callerAsks(sql, graph, memberId, now),
      ...(input.expectedWire && { expectedWire: input.expectedWire }),
    });
    // Withdrawal is a separate, all-grants operation. Only link the original approver to a readable Ask.
    if ("previous" in result && result.previous && input.call.op === "wire.delete") {
      const origin = grantOrigin(result.previous, combinedRequirements(graph, result.previous.id));
      const row = sql
        .exec<{ id: string }>(
          `SELECT a.id FROM asks a, json_each(a.spec, '$.answer.grants') g
        WHERE a.state='approved' AND json_extract(a.spec,'$.answer.by')=?
          AND json_extract(g.value,'$.id')=? AND json_extract(g.value,'$.revision')=? LIMIT 1`,
          memberId,
          origin.id,
          origin.revision,
        )
        .toArray()[0];
      const ask = row && store.getAsk(sql, row.id);
      if (ask && (readsAsk(graph, ask, memberId, now) || holdsTopRoom(graph, memberId, "ask.read", now)))
        return { ...identity, ...result, approvalId: ask.id };
    }
    return { ...identity, ...result };
  }
  const { visible, scope } = scopeOf(graph, memberId, READ_MAP, now, map);
  const room = "roomId" in input ? visible.rooms.find((r) => r.id === input.roomId) : undefined;
  const card = "cardId" in input ? visible.cards.find((c) => c.id === input.cardId) : undefined;
  if (!room && !card) return unavailable;
  const target = room ? roomTarget(room.id) : cardTarget(card!.id);
  const allowed = (op: string, on: Target) =>
    evaluateRule(
      graph,
      {
        caller: memberId,
        passkey: passkey || canUsePasskey(viewer.verifier),
        requirements: [{ ...on, level: "control", op }],
      },
      now,
    ).verdict;
  const ids = new Set(visible.wires.map((wire) => wire.id));
  const audience = (on: Target) =>
    accessAudience(map?.display ?? graph, on, context, scope.admin, ids, undefined, map);
  const listed = (w: Wire) => ({ ...w, ...map?.conditions(w.id) });
  const wires = scope.wires.get(targetKey(target)) ?? [];
  const inheritedWires = inheritanceChain(graph, target)
    .slice(1)
    .flatMap((link) => scope.wires.get(targetKey(link)) ?? []);
  const removal = map ? null : allowed("wire.delete", target);
  const common = {
    ...identity,
    canInvite:
      context.pauseMode === "off" &&
      room?.id !== PRIVATE_ROOM_ID &&
      (map ? map.canReview(target, "wire.set") : allowed("wire.set", target) !== "refuse"),
    canRemove:
      room?.id !== PRIVATE_ROOM_ID &&
      // A Pause stops nobody from taking a share away.
      (map
        ? map.canReview(target, "wire.delete")
        : removal === "run" || (context.pauseMode === "off" && removal === "ask")),
    canEnroll:
      context.pauseMode === "off" &&
      (map ? map.canEnroll : allowed("member.set", roomTarget(KITSHN_ROOM_ID)) === "run"),
    directWiresComplete: controls(scope, target),
    wires: wires.map(listed),
    inheritedWires: inheritedWires.map(listed),
    ...audience(target),
  };
  if (room)
    return {
      kind: "room",
      ...common,
      roomId: room.id,
      name: room.name,
      descendants: visibleDescendants(graph, new Set([targetKey(target)]), visible).map((child) => ({
        target: child,
        ...audience(child),
      })),
    };
  return { kind: "card", ...common, cardId: card!.id, name: cardTitle(card!) };
}

// ── diagnostics.read ────────────────────────────────────────────────────────

const cfView = (
  sql: SqlStorage,
  now: number,
  row: store.CfObject,
  cardId: string | null,
): typeof CfObjectView.Type => {
  const error = decodeError(row.error);
  const holder = error?.holder ?? null;
  return {
    kind: row.kind,
    key: row.key,
    state:
      row.error !== null
        ? "error"
        : row.desired === null
          ? "deleting"
          : row.applied === null
            ? "pending"
            : "applied",
    error: error?.message ?? null,
    attempts: error?.attempts ?? 0,
    retryAt: row.retryAt,
    cardId,
    effect: error === null ? null : (error.effect ?? unknownEffect(row.kind)),
    since: error?.since ?? null,
    quietUntil: error === null ? null : quietUntil(error, row.retryAt),
    holder: holder?.worker ?? null,
    guard: error?.guard ?? null,
    takeover:
      holder === null
        ? null
        : approvedWorker(sql, row.key, now) === holder.worker
          ? "approved"
          : holder.offer
            ? "offer"
            : null,
  };
};

/** What waits and has no row of its own (`reconcile/waits.ts`). An old application lets people in, so it comes first. */
function waitViews(sql: SqlStorage): (typeof CfObjectView.Type)[] {
  const { admin, passkey, leftovers } = cfWaits(sql);
  const view = (
    wait: Wait | undefined,
    of: Pick<typeof CfObjectView.Type, "kind" | "key"> & { readonly effect: ProblemEffect },
  ): (typeof CfObjectView.Type)[] =>
    wait === undefined
      ? []
      : [
          {
            ...of,
            state: "error",
            error: wait.message,
            attempts: wait.attempts,
            retryAt: wait.retryAt,
            cardId: null,
            since: wait.since,
            quietUntil: quietUntil(
              {
                message: wait.message,
                attempts: wait.attempts,
                since: wait.since,
                effect: of.effect,
                ...(wait.refused ? { refused: true as const } : {}),
              },
              wait.retryAt,
            ),
            holder: null,
            guard: null,
            takeover: null,
          },
        ];
  return [
    ...view(leftovers, {
      kind: "access_app",
      key: "the applications from before the copy",
      effect: "exposed",
    }),
    ...view(admin, { kind: "access_policy", key: ADMIN_PEOPLE_NAME, effect: "stale" }),
    ...view(passkey, { kind: "access_policy", key: FRESH_PASSKEY_NAME, effect: "stale" }),
  ];
}

const changeView = ({ id, at, memberName, summary, undoneBy }: ReturnType<typeof changeRows>[number]) => ({
  id,
  at,
  memberName,
  summary,
  undoneBy,
});

const DIAGNOSTIC_ROWS = 20;

function jobViews(sql: SqlStorage, graph: Graph, query: string, ...bindings: SqlStorageValue[]) {
  return sql
    .exec<{ id: string }>(query, ...bindings)
    .toArray()
    .flatMap(({ id }) => store.getJob(sql, id) ?? [])
    .map((job): typeof JobView.Type => ({
      id: job.id,
      kind: job.kind,
      state: job.state,
      cardId: job.cardId,
      callerName: nameOf(graph, job.caller),
      summary: job.summary,
      createdAt: job.createdAt,
    }));
}

function diagnoseCard(
  source: IntrospectSource,
  graph: Graph,
  viewer: MemberId,
  cardId: CardId,
  now: number,
  changes = true,
) {
  const registry = source.registry();
  const card = graph.cards.get(cardId);
  // The rule checked `view` on the card, so it exists.
  if (card === undefined) throw new Error(`diagnostics.read passed the rule for a missing card ${cardId}`);
  const { scope, visible } = scopeOf(graph, viewer, "diagnostics.read", now);
  const room = graph.rooms.get(card.roomId)!;
  const parent = room.parentRoomId === null ? null : graph.rooms.get(room.parentRoomId)!;
  // A body that its plugin cannot read has no declared exposures; the reconciler logs the same error and goes on.
  let declared: readonly { readonly hostname: string }[] = [];
  try {
    declared = registry.exposuresOf(card);
  } catch (exposureError) {
    console.error(`v3 diagnostics: the exposures of card ${card.id} failed`, exposureError);
  }
  const hostnames = new Set([
    ...declared.map((exposure) => exposure.hostname),
    ...daemonTunnels(source.sql, graph)
      .filter((tunnel) => tunnel.cardId === card.id)
      .map((tunnel) => tunnel.hostname),
  ]);
  // The reconciler's rows (`<cardId>:<host>`), the adopted v2 apps (`app:<cardId>:<host>`), and rows keyed by host.
  const cloudflare = source.sql
    .exec<{ kind: string; key: string }>("SELECT kind, key FROM cf_objects ORDER BY kind, key")
    .toArray()
    .filter(
      ({ kind, key }) =>
        key.startsWith(`${card.id}:`) ||
        (kind === ACCESS_KIND && key.startsWith(`app:${card.id}:`)) ||
        hostnames.has(key),
    )
    .flatMap(({ kind, key }) => store.getCfObject(source.sql, kind, key) ?? [])
    .map((row) => cfView(source.sql, now, row, card.id));
  const full = controls(scope, cardTarget(card.id));
  const placeId = machinePlace(card);
  const place = placeId === null ? undefined : graph.cards.get(placeId);
  return {
    scope: "card" as const,
    card: cardView(registry, scope, card),
    room: roomView(scope, room),
    parentRoom: parent === null ? null : roomView(scope, parent),
    inheritedWires: inheritanceChain(graph, cardTarget(card.id))
      .slice(1)
      .flatMap((link) => scope.wires.get(targetKey(link)) ?? [])
      .map((wire) => wireView(scope.graph, wire, scope.map)),
    cloudflare,
    machine:
      place === undefined || !visible.cards.some((item) => item.id === place.id)
        ? null
        : machineInfo(place, source.machine(place.id), canCheckRoute(graph, viewer, place.id, now)),
    changes:
      full && changes
        ? changeRows(source.sql, scope.graph, {
            before: null,
            cardId: card.id,
            limit: DIAGNOSTIC_ROWS,
            text: (text) => shownText(graph, text, viewer, now),
          }).map(changeView)
        : [],
    jobs: jobViews(
      source.sql,
      scope.graph,
      `SELECT id FROM jobs WHERE card_id = ? OR (place_id = ? AND ${SHOWN_JOB}) ORDER BY created_at DESC, id LIMIT ?`,
      card.id,
      card.id,
      ...shownJobArgs(jobReader(graph, viewer, now)),
      DIAGNOSTIC_ROWS,
    ),
  };
}

const DAY = 24 * 60 * 60 * 1000;

const APP_KEYS: ReadonlySet<string> = new Set(MCP_ROWS.map(([, key]) => key));
/**
 * How many objects of each kind there are, and the failed or waiting ones, worst first, so the cap never drops the worst.
 * `more`: how many it dropped. One scan answers both, because a scan of this table reads several hundred rows.
 */
function cfObjects(sql: SqlStorage, limit: number) {
  const effect = "CASE WHEN json_valid(error) THEN json_extract(error, '$.effect') END";
  const rank = [
    "CASE WHEN error IS NULL AND retry_at IS NULL THEN NULL",
    ...PROBLEM_EFFECTS.map((each, index) => `WHEN ${effect} = '${each}' THEN ${index}`),
    `WHEN error IS NULL THEN ${PROBLEM_EFFECTS.length}`,
    `WHEN kind LIKE '%access%' THEN ${PROBLEM_EFFECTS.indexOf(unknownEffect("access_app"))}`,
    `ELSE ${PROBLEM_EFFECTS.indexOf(unknownEffect("dns"))} END`,
  ].join(" ");
  const counts: Record<string, number> = {};
  const problems: { kind: string; key: string; rank: number }[] = [];
  for (const { kind, key, rank: found } of sql.exec<{ kind: string; key: string; rank: number | null }>(
    `SELECT kind, key, ${rank} AS rank FROM cf_objects ORDER BY kind, key`,
  )) {
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (found !== null && !APP_KEYS.has(key)) problems.push({ kind, key, rank: found });
  }
  // The sort is stable, so equal ones keep their order by kind and key.
  const shown = problems.sort((a, b) => a.rank - b.rank).slice(0, limit);
  return {
    counts,
    rows: shown.flatMap(({ kind, key }) => store.getCfObject(sql, kind, key) ?? []),
    more: problems.length - shown.length,
  };
}

/** The whole-system diagnosis of `diagnostics.read` without `cardId`, which `GET /api/diagnostics` also serves. */
export function diagnoseSystem(source: IntrospectSource, graph: Graph, viewer: MemberId, now: number) {
  const sql = source.sql;
  const shown = shownGraph(graph, viewer, now);
  let hosts: ReadonlyMap<string, CardId> | undefined;
  /** An Access object names its card in its key, a record or route its host. A tunnel belongs to a machine. */
  const cardOf = ({ kind, key, desired }: store.CfObject): string | null => {
    const named = key.replace(/^app:/, "").split(":")[0]!;
    if (graph.cards.has(named)) return named;
    const host = kind === "tunnel_ingress" ? ingressHosts(desired)[0] : key;
    const card = (hosts ??= claimedHostnames(sql, graph)).get(host?.toLowerCase() ?? "");
    if (card === undefined) return null;
    return kind === "tunnel_ingress" ? (graph.cards.get(card)?.placeId ?? null) : card;
  };
  const { counts, ...failed } = cfObjects(sql, DIAGNOSTIC_ROWS * 5);
  return {
    scope: "system" as const,
    plugins: listPlugins(source, graph, viewer, now),
    pauseMode: pauseModeOf(sql),
    counts: {
      rooms: graph.rooms.size,
      cards: graph.cards.size,
      members: graph.members.size,
      wires: graph.wires.size,
      pendingAsks: pendingAsks(sql, now).length,
    },
    cloudflare: {
      counts,
      problems: [...waitViews(sql), ...failed.rows.map((row) => cfView(sql, now, row, cardOf(row)))],
      moreProblems: failed.more,
    },
    changes: changeRows(sql, shown, {
      before: null,
      cardId: null,
      limit: DIAGNOSTIC_ROWS,
      text: (text) => shownText(graph, text, viewer, now),
    }).map(changeView),
    failedJobs: jobViews(
      sql,
      shown,
      "SELECT id FROM jobs WHERE state = 'failed' AND created_at > ? ORDER BY created_at DESC, id LIMIT ?",
      now - 7 * DAY,
      DIAGNOSTIC_ROWS,
    ),
  };
}

// ── The plugins ─────────────────────────────────────────────────────────────

/** The requirement of a whole-system read: `view` on the top Room, which only owners hold by default. */
const onTopRoom = () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "view" as const }];

export function introspectionPlugins(source: IntrospectSource): Plugin[] {
  const { sql } = source;
  return [
    {
      kind: "plugins",
      ops: {
        list: callOp({
          description:
            "List the edge plugins, the machines with their plugins, and the runtime settings of kitshn. Owners only.",
          input: Schema.Struct({}),
          output: PluginsList,
          level: "view",
          read: "rule",
          shows: {},
          after: READS,
          requires: onTopRoom,
          run: async (context) => listPlugins(source, loadGraph(sql), context.caller.memberId, context.now),
        }),
      },
    },
    {
      kind: "state",
      ops: {
        readiness: readiness(source),
        access: callOp({
          description:
            "Read visible access to a Card or Room and its visible descendants, or preview a Wire change. A partial result omits hidden Wires, group members and Site policy.",
          input: AccessInput,
          output: AccessResult,
          level: "view",
          read: "caller",
          passive: true,
          requires: () => [],
          // The look at a change of a share stays with the ordinary rules.
          run: async (context, input) =>
            readAccess(
              sql,
              context,
              input,
              "call" in input ? undefined : source.map?.(context.caller.memberId, context.now),
            ),
        }),
        read: callOp({
          description:
            "Read the part of the map that you reach: Rooms, cards, Wires, Members, machines, and the Asks that you made or can answer.",
          input: Schema.Struct({ _passive: Schema.optionalKey(Schema.Literal(true)) }),
          output: StateSummary,
          level: "view",
          read: "caller",
          passive: true,
          requires: () => [],
          run: async (context) => {
            const { memberId } = context.caller;
            const requests = await source.requests?.(memberId);
            return sampleSql(sql, "state.read", (measured) => {
              const graph = wholeGraph(sql);
              const map = source.map?.(memberId, context.now);
              return readStateSummary(
                { ...source, sql: measured },
                map?.authority ?? graph,
                memberId,
                context.now,
                map,
                graph,
                requests,
              );
            });
          },
        }),
      },
    },
    {
      kind: "diagnostics",
      ops: {
        set_history: setHistory(
          sql,
          (memberId, summary) => source.settingChanged?.(memberId, summary),
          (memberId, did) => source.tellOwners?.(memberId, did),
        ),
        set_plan: setPlan(sql, (memberId, plan) => source.planChanged?.(memberId, plan)),
        read: callOp({
          description:
            "Diagnose one card (its Wires, Cloudflare objects, machine, changes and jobs), or without cardId the whole system (owners only).",
          /** Without `cardId`, the whole system. */
          input: Schema.Struct({
            cardId: Schema.optionalKey(Schema.NullOr(CardIdSchema)),
            /**
             * `false` leaves out the changes of the card, and the answer has none. They cost by far the most: kitshn
             * looks into each change of the map, back to the twentieth of this card.
             */
            changes: Schema.optionalKey(Schema.Boolean),
          }),
          output: Diagnostics,
          level: "view",
          read: "rule",
          shows: {
            cardId: decides.line((id: string | null | undefined, _input: unknown, names) =>
              id == null
                ? said`Reads the state of the whole kitshn.`
                : said`Reads the state of ${names.card(id)}.`,
            ),
            changes: details.when("With its changes.", "Without its changes."),
          },
          after: READS,
          requires: ({ cardId = null }) =>
            cardId === null ? onTopRoom() : [{ ...cardTarget(cardId), level: "view" as const }],
          run: async (context, { cardId = null, changes = true }) => {
            // As `stores.check`: the Jobs, changes and Cloudflare objects of a card are not for the public, even of a public card.
            if (context.caller.memberId === EVERYONE_MEMBER_ID)
              throw new PluginError("refused", "Sign in to diagnose a card.");
            const graph = wholeGraph(sql);
            return cardId === null
              ? sampleSql(sql, "diagnostics.system", (measured) =>
                  diagnoseSystem({ ...source, sql: measured }, graph, context.caller.memberId, context.now),
                )
              : diagnoseCard(source, graph, context.caller.memberId, cardId, context.now, changes);
          },
        }),
      },
    },
  ];
}
