// The check of the move from the admin card to the top Room (`scripts/top-room-check.ts`). It compares two
// `kitshn state --json` exports of an owner: the Access policy of every card, and the verdict of the rule for every
// leaf over every op and target. It also runs the rule as it is after the admin path goes, so the owner sees what
// that removal changes before it ships. Delete this file and the script when the admin card is gone.
import { effectiveAudience } from "./audience.ts";
import { compileAccess, type AccessAllow } from "./compile.ts";
import {
  ADMIN_KIND,
  KITSHN_ROOM_ID,
  LEVELS,
  PRIVATE_ROOM_ID,
  adminCard,
  buildGraph,
  canUsePasskey,
  cardTarget,
  roomTarget,
  targetKey,
  type CardId,
  type Graph,
  type GraphInput,
  type Level,
  type Member,
  type MemberId,
  type RoomId,
  type Target,
  type Verifier,
  type Wire,
  type WireId,
} from "./model.ts";
import { opNames } from "./ops.ts";
import { evaluateRule } from "./rule.ts";

/** One Wire of a `state.read` answer (`WireView` of `packages/edge/src/v3/shared/reads.ts`). */
interface WireExport {
  readonly id: string;
  readonly targetKind: "room" | "card";
  readonly targetId: string;
  readonly who: string;
  readonly level: Level;
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  readonly asks: string | null;
  readonly endsAt: number | null;
}

/** The part of a `state.read` answer (`StateSummary`) that the check reads. */
export interface StateExport {
  /** Only an owner gets the whole graph. */
  readonly admin: boolean;
  readonly rooms: readonly {
    readonly id: string;
    readonly name: string;
    readonly parentRoomId: string | null;
    readonly public: boolean;
    readonly wires: readonly WireExport[];
  }[];
  readonly cards: readonly {
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly roomId: string;
    readonly placeId: string | null;
    readonly public: boolean;
    readonly wires: readonly WireExport[];
  }[];
  readonly members: readonly {
    readonly id: string;
    readonly kind: "leaf" | "set";
    readonly name: string;
    readonly verifier: Verifier | null;
    readonly externalId: string | null;
    readonly memberIds: readonly string[];
  }[];
}

const toWire = (wire: WireExport): Wire => {
  const fields = {
    id: wire.id as WireId,
    who: wire.who as MemberId,
    level: wire.level,
    ops: wire.ops,
    needsPasskey: wire.needsPasskey,
    asks: wire.asks as MemberId | null,
    endsAt: wire.endsAt,
  };
  return wire.targetKind === "room"
    ? { ...fields, targetKind: "room", targetId: wire.targetId as RoomId }
    : { ...fields, targetKind: "card", targetId: wire.targetId as CardId };
};

/** The graph input of an export. A partial export (not of an owner) throws, because its verdicts would be wrong. */
export function graphInputOf(state: StateExport): GraphInput {
  if (state.admin !== true)
    throw new Error("The export is not of an owner, so it holds only a part of the graph.");
  return {
    rooms: state.rooms.map(({ id, name, parentRoomId, public: isPublic }) => ({
      id: id as RoomId,
      name,
      parentRoomId: parentRoomId as RoomId | null,
      public: isPublic,
    })),
    cards: state.cards.map((card) => ({
      id: card.id as CardId,
      kind: card.kind,
      placeId: card.placeId as CardId | null,
      roomId: card.roomId as RoomId,
      public: card.public,
      body: { title: card.title },
    })),
    wires: [...state.rooms, ...state.cards].flatMap((holder) => holder.wires.map(toWire)),
    members: state.members.map((member): Member => {
      const id = member.id as MemberId;
      if (member.kind === "set")
        return { kind: "set", id, name: member.name, memberIds: member.memberIds as readonly MemberId[] };
      if (member.verifier === null || member.externalId === null)
        throw new Error(`The leaf ${member.id} has no verifier or no identity.`);
      return {
        kind: "leaf",
        id,
        name: member.name,
        verifier: member.verifier,
        externalId: member.externalId,
      };
    }),
  };
}

type Verdict = "run" | "ask" | "refuse" | "absent";

/** A graph with the rule that reads it: the target that stands in for another one, or null when it has none. */
interface World {
  readonly graph: Graph;
  readonly standIn: (target: Target) => Target | null;
}

const has = (graph: Graph, target: Target) =>
  target.targetKind === "room" ? graph.rooms.has(target.targetId) : graph.cards.has(target.targetId);

/** The rule of today: the Private room holds no Wires, so the admin card stands in for it. */
function worldOfToday(input: GraphInput): World {
  const graph = buildGraph(input);
  const admin = adminCard(graph);
  return {
    graph,
    standIn: (target) =>
      target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID
        ? admin && cardTarget(admin.id)
        : target,
  };
}

/** The rule after the admin path goes: no admin card, and the top Room stands in for it. */
function worldWithoutAdmin(input: GraphInput): World {
  const admins = new Set(input.cards.filter((card) => card.kind === ADMIN_KIND).map((card) => card.id));
  const isAdmin = (target: Target) => target.targetKind === "card" && admins.has(target.targetId);
  const graph = buildGraph({
    ...input,
    cards: input.cards.filter((card) => !admins.has(card.id)),
    wires: input.wires.filter((wire) => !isAdmin(wire)),
  });
  const top = graph.rooms.has(KITSHN_ROOM_ID) ? roomTarget(KITSHN_ROOM_ID) : null;
  return { graph, standIn: (target) => (isAdmin(target) ? top : target) };
}

interface Check {
  readonly caller: MemberId;
  readonly passkey: boolean;
  readonly target: Target;
  readonly level: Level;
  /** null: the full level, which only an `ops: null` Wire covers. */
  readonly op: string | null;
}

function verdictOf(world: World, check: Check, now: number): Verdict {
  const target = world.standIn(check.target);
  if (target === null || !has(world.graph, target)) return "absent";
  if (world.graph.members.get(check.caller)?.kind !== "leaf") return "absent";
  const requirements = [{ ...target, level: check.level, op: check.op }];
  return evaluateRule(world.graph, { caller: check.caller, passkey: check.passkey, requirements }, now)
    .verdict;
}

/**
 * Every op that can get its own verdict: the kernel ops, each op that a Wire names, and one made-up op per namespace
 * pattern and for `*`, which stands for the ops that no Wire names.
 */
function opsOf(inputs: readonly GraphInput[]): string[] {
  const ops = new Set<string>([...opNames, "other.op"]);
  for (const input of inputs)
    for (const wire of input.wires)
      for (const pattern of wire.ops ?? [])
        if (pattern.endsWith(".*")) ops.add(`${pattern.slice(0, -2)}.other`);
        else if (pattern !== "*") ops.add(pattern);
  return [...ops].sort();
}

function checksOf(inputs: readonly GraphInput[]): Check[] {
  const targets = new Map<string, Target>();
  const leaves = new Map<MemberId, Verifier>();
  for (const input of inputs) {
    for (const room of input.rooms) targets.set(`room:${room.id}`, roomTarget(room.id));
    for (const card of input.cards) targets.set(`card:${card.id}`, cardTarget(card.id));
    for (const member of input.members) if (member.kind === "leaf") leaves.set(member.id, member.verifier);
  }
  const ops = [null, ...opsOf(inputs)];
  const checks: Check[] = [];
  for (const [caller, verifier] of leaves)
    for (const passkey of canUsePasskey(verifier) ? [false, true] : [false])
      for (const target of targets.values())
        for (const level of LEVELS) for (const op of ops) checks.push({ caller, passkey, target, level, op });
  return checks;
}

export interface VerdictChange {
  readonly check: Check;
  readonly from: Verdict;
  readonly to: Verdict;
}

export interface AccessChange {
  readonly cardId: CardId;
  readonly title: string;
  /** null: the card is in one export only. */
  readonly bypass: { readonly from: boolean | null; readonly to: boolean | null } | null;
  readonly gained: readonly AccessAllow[];
  readonly lost: readonly AccessAllow[];
}

export interface TopRoomReport {
  readonly checks: number;
  /** What Cloudflare Access lets in for each card, from the first export to the second. */
  readonly access: readonly AccessChange[];
  /** The rule of today, from the first export to the second. */
  readonly verdicts: readonly VerdictChange[];
  /** The second export, from the rule of today to the rule after the admin path goes. */
  readonly withoutAdmin: readonly VerdictChange[];
  /** The persons that hold the top Room for K-105: permanent `control` with no op list and no Ask. */
  readonly owners: readonly string[];
  /**
   * The part of `withoutAdmin` that stops the admin path from going: a named op that gets a worse verdict, in the best
   * session of its caller (a passkey session when the leaf can use one). Only the full level may change, because an
   * `ops: ["*"]` Wire never gives it, and a session with no passkey may lose what a passkey Wire needs.
   */
  readonly losses: readonly VerdictChange[];
}

/** Ready to remove the admin path: a person holds the top Room, and no leaf loses a named op. */
export const isReady = (report: TopRoomReport) => report.owners.length > 0 && report.losses.length === 0;

const RANK: Record<Verdict, number> = { run: 2, ask: 1, refuse: 0, absent: 0 };

const allowKey = (entry: AccessAllow) => `${entry.leafId}\n${entry.needsPasskey}`;

function accessChanges(before: Graph, after: Graph, now: number): AccessChange[] {
  const titles = new Map<CardId, string>();
  for (const graph of [before, after])
    for (const card of graph.cards.values())
      titles.set(card.id, (card.body as { readonly title: string }).title);
  const changes: AccessChange[] = [];
  for (const [cardId, title] of titles) {
    const from = before.cards.has(cardId) ? compileAccess(before, cardId, now) : null;
    const to = after.cards.has(cardId) ? compileAccess(after, cardId, now) : null;
    const old = new Set((from?.allow ?? []).map(allowKey));
    const next = new Set((to?.allow ?? []).map(allowKey));
    const gained = (to?.allow ?? []).filter((entry) => !old.has(allowKey(entry)));
    const lost = (from?.allow ?? []).filter((entry) => !next.has(allowKey(entry)));
    const bypass =
      from?.bypass === to?.bypass ? null : { from: from?.bypass ?? null, to: to?.bypass ?? null };
    if (bypass !== null || gained.length > 0 || lost.length > 0)
      changes.push({ cardId, title, bypass, gained, lost });
  }
  return changes;
}

/** The persons that hold the top Room as K-105 counts them. Empty: the admin path cannot go yet. */
export function topRoomOwners(graph: Graph, now: number): string[] {
  if (!graph.rooms.has(KITSHN_ROOM_ID)) return [];
  const owners = new Set<string>();
  for (const grant of effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now).grants)
    if (
      grant.verifier === "person" &&
      grant.level === "control" &&
      grant.ops === null &&
      grant.asks === null &&
      grant.endsAt === null
    )
      owners.add(grant.externalId);
  return [...owners].sort();
}

export function compareExports(before: StateExport, after: StateExport, now: number): TopRoomReport {
  const inputs = [graphInputOf(before), graphInputOf(after)] as const;
  const [old, next] = [worldOfToday(inputs[0]), worldOfToday(inputs[1])];
  const later = worldWithoutAdmin(inputs[1]);
  const checks = checksOf(inputs);
  const passkeyLeaves = new Set(
    inputs[1].members.flatMap((member) =>
      member.kind === "leaf" && canUsePasskey(member.verifier) ? [member.id] : [],
    ),
  );
  const verdicts: VerdictChange[] = [];
  const withoutAdmin: VerdictChange[] = [];
  for (const check of checks) {
    const from = verdictOf(old, check, now);
    const to = verdictOf(next, check, now);
    if (from !== to) verdicts.push({ check, from, to });
    // A leaf or target that only the first export holds has no verdict to keep.
    if (to === "absent") continue;
    const after = verdictOf(later, check, now);
    if (to !== after) withoutAdmin.push({ check, from: to, to: after });
  }
  return {
    checks: checks.length,
    access: accessChanges(old.graph, next.graph, now),
    verdicts,
    withoutAdmin,
    owners: topRoomOwners(next.graph, now),
    losses: withoutAdmin.filter(
      ({ check, from, to }) =>
        check.op !== null && check.passkey === passkeyLeaves.has(check.caller) && RANK[to] < RANK[from],
    ),
  };
}

const some = (items: readonly string[], limit: number) =>
  `${items.slice(0, limit).join(", ")}${items.length > limit ? ", …" : ""}`;

/** The verdict changes as text: one line per caller, change, level and set of ops, with the targets that it holds for. */
function verdictLines(changes: readonly VerdictChange[], names: (id: string) => string): string[] {
  const push = (groups: Map<string, string[]>, key: string, item: string) => {
    const items = groups.get(key);
    if (items) items.push(item);
    else groups.set(key, [item]);
  };
  const opsOn = new Map<string, string[]>();
  for (const { check, from, to } of changes) {
    const who = names(check.caller) + (check.passkey ? " (passkey)" : "");
    const key = [`${who}  ${from} → ${to}  ${check.level}`, targetKey(check.target)].join("\n");
    push(opsOn, key, check.op ?? "(full level)");
  }
  const targetsOf = new Map<string, string[]>();
  for (const [key, ops] of opsOn) {
    const [head = "", target = ""] = key.split("\n");
    push(targetsOf, `${head}  ${ops.length === 1 ? "1 op" : `${ops.length} ops`}: ${some(ops, 6)}`, target);
  }
  return [...targetsOf].map(
    ([head, targets]) =>
      `  ${head}\n    on ${targets.length === 1 ? "1 target" : `${targets.length} targets`}: ${some(targets, 8)}`,
  );
}

export function renderReport(report: TopRoomReport, after: StateExport): string {
  const nameOf = new Map(after.members.map((member) => [member.id, member.name]));
  const names = (id: string) => nameOf.get(id) ?? id;
  const entry = (allow: AccessAllow) =>
    `${names(allow.leafId)} <${allow.externalId}>${allow.needsPasskey ? " (passkey)" : ""}`;
  const section = (title: string, lines: readonly string[]) => [
    `${title}: ${lines.length === 0 ? "no change" : ""}`,
    ...lines,
    "",
  ];
  return [
    ...section(
      "Access of each card, first export → second export",
      report.access.flatMap(({ cardId, title, bypass, gained, lost }) => [
        `  card:${cardId} "${title}"`,
        ...(bypass === null ? [] : [`    bypass ${bypass.from} → ${bypass.to}`]),
        ...gained.map((allow) => `    + ${entry(allow)}`),
        ...lost.map((allow) => `    - ${entry(allow)}`),
      ]),
    ),
    ...section("Rule verdicts, first export → second export", verdictLines(report.verdicts, names)),
    ...section(
      "Rule verdicts of the second export, today → without the admin path",
      verdictLines(report.withoutAdmin, names),
    ),
    `Checked ${report.checks} calls.`,
    ...(report.owners.length === 0
      ? [
          `Not ready: no person holds a permanent control Wire with no ops and no asks on the Room ${KITSHN_ROOM_ID}.`,
        ]
      : []),
    ...(report.losses.length === 0
      ? []
      : [
          "Not ready: without the admin path these Members lose ops. Add their Wires to the Room kitshn first:",
          ...verdictLines(report.losses, names),
        ]),
    ...(isReady(report) ? [`Ready: ${report.owners.join(", ")} hold the Room ${KITSHN_ROOM_ID}.`] : []),
  ].join("\n");
}
