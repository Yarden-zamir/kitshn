// The check of the move from the admin card to the top Room (`scripts/top-room-check.ts`). It compares two
// `kitshn state --json` exports of an owner: the Access policy of every card, and the verdict of the rule for every
// leaf over every op and target. Delete this file and the script when no map holds an old admin card.
import { effectiveAudience } from "./audience.ts";
import { compileAccess, type AccessAllow } from "./compile.ts";
import { buildGraph } from "./build.ts";
import {
  KITSHN_ROOM_ID,
  LEVELS,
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

type Verdict = "run" | "ask" | "refuse";

const has = (graph: Graph, target: Target) =>
  target.targetKind === "room" ? graph.rooms.has(target.targetId) : graph.cards.has(target.targetId);

interface Check {
  readonly caller: MemberId;
  readonly passkey: boolean;
  readonly target: Target;
  readonly level: Level;
  /** null: the full level, which only an `ops: null` Wire covers. */
  readonly op: string | null;
}

/** The verdict of the rule, or null when the graph has no such target or leaf: it has no verdict to compare. */
function verdictOf(graph: Graph, check: Check, now: number): Verdict | null {
  if (!has(graph, check.target) || graph.members.get(check.caller)?.kind !== "leaf") return null;
  const requirements = [{ ...check.target, level: check.level, op: check.op }];
  return evaluateRule(graph, { caller: check.caller, passkey: check.passkey, requirements }, now).verdict;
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
  /** null: the bypass stays the same. */
  readonly bypass: { readonly from: boolean; readonly to: boolean } | null;
  readonly gained: readonly AccessAllow[];
  readonly lost: readonly AccessAllow[];
}

export interface TopRoomReport {
  readonly checks: number;
  /** What Cloudflare Access lets in for each card, from the first export to the second. */
  readonly access: readonly AccessChange[];
  /** The rule, from the first export to the second, for each leaf and target that both exports hold. */
  readonly verdicts: readonly VerdictChange[];
  /** The Rooms and cards that only one export holds, such as the deleted admin card, as target keys. */
  readonly onlyBefore: readonly string[];
  readonly onlyAfter: readonly string[];
  /** The persons that hold the top Room for K-105: permanent `control` with no op list and no Ask. */
  readonly owners: readonly string[];
}

/**
 * Ready: K-105 holds on the second export, and no leaf gets another verdict on a Room or card that both exports hold.
 * Deleting the old admin card changes only a target that one export holds.
 */
export const isReady = (report: TopRoomReport) => report.owners.length > 0 && report.verdicts.length === 0;

const allowKey = (entry: AccessAllow) => `${entry.leafId}\n${entry.needsPasskey}`;

function accessChanges(before: Graph, after: Graph, now: number): AccessChange[] {
  const titles = new Map<CardId, string>();
  for (const graph of [before, after])
    for (const card of graph.cards.values())
      titles.set(card.id, (card.body as { readonly title: string }).title);
  const changes: AccessChange[] = [];
  for (const [cardId, title] of titles) {
    // A card in one export only shows under "Rooms and cards in one export only".
    if (!before.cards.has(cardId) || !after.cards.has(cardId)) continue;
    const from = compileAccess(before, cardId, now);
    const to = compileAccess(after, cardId, now);
    const old = new Set(from.allow.map(allowKey));
    const next = new Set(to.allow.map(allowKey));
    const gained = to.allow.filter((entry) => !old.has(allowKey(entry)));
    const lost = from.allow.filter((entry) => !next.has(allowKey(entry)));
    const bypass = from.bypass === to.bypass ? null : { from: from.bypass, to: to.bypass };
    if (bypass !== null || gained.length > 0 || lost.length > 0)
      changes.push({ cardId, title, bypass, gained, lost });
  }
  return changes;
}

/** The persons that hold the top Room as K-105 counts them. */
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
  const [old, next] = [buildGraph(inputs[0]), buildGraph(inputs[1])];
  const checks = checksOf(inputs);
  const verdicts: VerdictChange[] = [];
  for (const check of checks) {
    const from = verdictOf(old, check, now);
    const to = verdictOf(next, check, now);
    if (from !== null && to !== null && from !== to) verdicts.push({ check, from, to });
  }
  const targetKeys = (input: GraphInput) =>
    new Set([
      ...input.rooms.map((room) => targetKey(roomTarget(room.id))),
      ...input.cards.map((card) => targetKey(cardTarget(card.id))),
    ]);
  const [oldKeys, nextKeys] = [targetKeys(inputs[0]), targetKeys(inputs[1])];
  return {
    checks: checks.length,
    access: accessChanges(old, next, now),
    verdicts,
    onlyBefore: [...oldKeys].filter((key) => !nextKeys.has(key)).sort(),
    onlyAfter: [...nextKeys].filter((key) => !oldKeys.has(key)).sort(),
    owners: topRoomOwners(next, now),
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
    ...section("Rooms and cards in one export only", [
      ...report.onlyBefore.map((key) => `  - ${key}`),
      ...report.onlyAfter.map((key) => `  + ${key}`),
    ]),
    `Checked ${report.checks} calls.`,
    ...(report.owners.length === 0
      ? [
          `Not ready: no person holds a permanent control Wire with no ops and no asks on the Room ${KITSHN_ROOM_ID}.`,
        ]
      : []),
    ...(report.verdicts.length === 0
      ? []
      : [`Not ready: ${report.verdicts.length} rule verdicts change. A Member lost a Wire it still needs.`]),
    ...(isReady(report) ? [`Ready: ${report.owners.join(", ")} hold the Room ${KITSHN_ROOM_ID}.`] : []),
  ].join("\n");
}
