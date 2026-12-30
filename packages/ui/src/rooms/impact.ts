// What an action does before it runs: the gate of the one rule for the viewer, and the matrix diff of the access
// that a move, a hoist or a new Room gains or loses. Pure and synchronous: it runs `evaluateRule` and `effectiveAudience` of the core,
// so the preview and the kernel cannot disagree (docs/v3/architecture.md section 2.2).
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  LEVELS,
  PRIVATE_ROOM_ID,
  asTarget,
  isActive,
  receivesWire,
  cardTarget,
  covers,
  effectiveAudience,
  effectiveWires,
  evaluateRule,
  getLeaf,
  kernelRequirements,
  leavesOf,
  opPatternCovers,
  targetKey,
  type Card,
  type Graph,
  type Grant,
  type KernelCall,
  type Level,
  type Member,
  type MemberId,
  type PauseMode,
  type Requirement,
  type Room,
  type RoomId,
  type Target,
  type Wire,
  roomTarget,
  approverList,
  isView,
} from "@kitshn/core/client";
import type { RoomsSnapshot } from "./source.ts";
import { kernelCall, publicCalls } from "./apply.ts";
import { cardFace, memberName } from "./face.ts";
import { cardsInside } from "./model.ts";

export type GateKind = "allow" | "passkey" | "ask" | "deny";

/** The verdict of the one rule for the viewer, with the Wire that decides it, in words for people. */
export interface Gate {
  readonly kind: GateKind;
  /** The Wire that asks for a passkey or an approval. */
  readonly wire?: Wire;
  /** The Room or card that `wire` sits on. */
  readonly viaTargetName?: string;
  /** The Member of `wire`. */
  readonly viaWhoName?: string;
  /** Who answers the Ask. */
  readonly approverName?: string;
  readonly approvers?: readonly MemberId[];
  /** More than one person has to. */
  readonly several?: boolean;
  /** One sentence: why this gate applies. */
  readonly reason: string;
  /** The word on the gate tag when it is not the word of `kind`: `Paused`. */
  readonly label?: string;
}

export const ALLOW: Gate = { kind: "allow", reason: "Allowed." };

export interface GateOptions {
  /**
   * Whether `graph` is the full admin graph (`snapshot.admin`). A non-admin receives `visibleGraph`, which omits
   * set leaves and nested sets, so a local `deny` can be a false positive; when `false`, `deny` from rule
   * evaluation becomes `ALLOW` so the control stays enabled and the kernel decides.
   */
  readonly complete?: boolean;
  /** On a partial map, enable a write with missing membership only when a visible Wire can confer it. */
  readonly requireVisibleWire?: boolean;
  /** Current pause mode (`snapshot.pauseMode`). Pause and lockdown refuse every op that can raise access, and new Asks. */
  readonly pauseMode?: PauseMode;
  /** Everybody who approves a Wire, where that is more than the one that the graph names. */
  readonly approvers?: Readonly<Record<string, readonly MemberId[]>> | undefined;
  /** The open looks inside. One of the viewer covers its reads. */
  readonly looks?: RoomsSnapshot["looks"];
}
export const gateOptionsOf = (
  snapshot: Pick<RoomsSnapshot, "admin" | "pauseMode" | "approvers" | "looks">,
): GateOptions => ({
  complete: snapshot.admin,
  pauseMode: snapshot.pauseMode,
  approvers: snapshot.approvers,
  looks: snapshot.looks,
});

const isPaused = (options?: GateOptions) => options?.pauseMode !== undefined && options.pauseMode !== "off";

/** A batch waits on its worst gate: a block stops it, an Ask waits on a person, a passkey is one confirm. */
const SEVERITY: Record<GateKind, number> = { allow: 0, passkey: 1, ask: 2, deny: 3 };
export const worstGate = (gates: readonly Gate[]): Gate =>
  gates.reduce((worst, gate) => (SEVERITY[gate.kind] > SEVERITY[worst.kind] ? gate : worst), ALLOW);

export function targetName(graph: Graph, target: Target): string {
  if (target.targetKind === "room") return graph.rooms.get(target.targetId)?.name ?? target.targetId;
  const card = graph.cards.get(target.targetId);
  return card ? cardFace(card).title : target.targetId;
}

/** `Owner → control Wire on Owner`. */
export const wireText = (graph: Graph, wire: Wire) =>
  `${memberName(graph, wire.who)} → ${wire.level} Wire on ${targetName(graph, asTarget(wire))}`;

const via = (graph: Graph, wire: Wire | undefined) =>
  wire === undefined
    ? {}
    : {
        wire,
        viaTargetName: targetName(graph, asTarget(wire)),
        viaWhoName: memberName(graph, wire.who),
      };

/** The viewer's grants on the requirement that cover it, with or without a passkey session. */
const myGrants = (graph: Graph, viewer: MemberId, requirement: Requirement, passkey: boolean, now: number) =>
  effectiveAudience(graph, asTarget(requirement), now).grants.filter(
    (grant) => grant.leafId === viewer && covers(grant, requirement, passkey),
  );

const wireOf = (graph: Graph, grant: Grant | undefined) =>
  grant === undefined ? undefined : graph.wires.get(grant.source.wireId);

/** The passkey Wire that the rule needs: the Wire of the first requirement that fails without a passkey. */
function passkeyWire(graph: Graph, viewer: MemberId, requirements: readonly Requirement[], now: number) {
  const fullOnly = (grant: Grant) => grant.asks === null && grant.needsPasskey;
  for (const requirement of requirements) {
    if (myGrants(graph, viewer, requirement, false, now).some((grant) => grant.asks === null)) continue;
    const wire = wireOf(graph, myGrants(graph, viewer, requirement, true, now).find(fullOnly));
    if (wire !== undefined) return wire;
  }
  return undefined;
}

/** The verdict of the one rule for `viewer` on `requirements`, with no passkey session, as the first call runs. */
export function gateOf(
  graph: Graph,
  viewer: MemberId,
  requirements: readonly Requirement[],
  now: number,
  options?: GateOptions,
): Gate {
  const relax = (gate: Gate): Gate => (options?.complete === false && gate.kind === "deny" ? ALLOW : gate);
  if (!graph.members.has(viewer)) return relax({ kind: "deny", reason: "You are not on this map." });
  // A Room that the viewer does not see, such as the top one.
  const absent = requirements.find((need) => need.targetKind === "room" && !graph.rooms.has(need.targetId));
  if (absent !== undefined) return { kind: "deny", reason: `Needs control on ${absent.targetId}.` };
  const verdict = evaluateRule(graph, { caller: viewer, passkey: false, requirements }, now);
  if (verdict.verdict === "run") return ALLOW;
  // A terminal covers one call, and the map does not know which one.
  const looks =
    options?.looks?.filter(({ caller, until, terminal }) => !terminal && caller === viewer && until > now) ??
    [];
  if (
    requirements.every(({ targetId, op }) =>
      looks.some(({ cardId, ops }) => cardId === targetId && op !== null && ops.includes(op)),
    )
  )
    return ALLOW;
  if (verdict.verdict === "ask") {
    if (isPaused(options)) return { kind: "deny", reason: "kitshn is paused (no new approvals)." };
    const [first] = verdict.pending;
    if (first === undefined) throw new Error("gateOf: an Ask with no pending requirement");
    const approver = first.approvers[0];
    if (approver === undefined) throw new Error("gateOf: a pending requirement with no approver");
    const wire = wireOf(
      graph,
      myGrants(graph, viewer, first.requirement, false, now).find((grant) => grant.asks === approver),
    );
    const all = (wire && options?.approvers?.[wire.id]) ?? [approver];
    const approverName = approverList(all, (id) => memberName(graph, id));
    return {
      kind: "ask",
      ...via(graph, wire),
      approverName,
      approvers: all,
      several: all.length > 1,
      reason: `Asks ${approverName}${wire ? ` via ${wireText(graph, wire)}` : ""}.`,
    };
  }
  if (verdict.reason === "missing" && verdict.passkeyHelps) {
    const wire = passkeyWire(graph, viewer, requirements, now);
    return {
      kind: "passkey",
      ...via(graph, wire),
      reason: `Requires passkey${wire ? ` via ${wireText(graph, wire)}` : ""}.`,
    };
  }
  if (verdict.reason !== "missing") return relax({ kind: "deny", reason: `Refused: ${verdict.reason}.` });
  const needs = verdict.missing.map(
    ({ requirement }) => `${requirement.level} on ${targetName(graph, asTarget(requirement))}`,
  );
  const denial: Gate = { kind: "deny", reason: `Needs ${needs.join(", ")}.` };
  if (options?.complete === false && options.requireVisibleWire) {
    // A projected map omits intermediate memberships and can omit the leaves of an approver set.
    const possible = (id: Wire["id"]) => {
      const wire = graph.wires.get(id);
      if (!wire) return false;
      const kind = graph.members.get(wire.who)?.kind;
      return wire.who === viewer || wire.who === EVERYONE_MEMBER_ID || kind === "set" || kind === "identity";
    };
    if (verdict.missing.some(({ conferredBy }) => !conferredBy.some(possible))) return denial;
  }
  return relax(denial);
}

/**
 * Whether Pause and Lockdown refuse `call`. It mirrors `allowedWhilePaused` of the kernel (packages/edge op.ts,
 * K-1504): a pause runs only the ops that lower access, so it also refuses `wire.set` and `room.create`.
 */
function blockedByPause(call: KernelCall): boolean {
  switch (call.op) {
    case "pause.set":
    case "wire.delete":
    case "member.delete":
      return false;
    case "card.move":
      return call.input.toRoomId !== PRIVATE_ROOM_ID;
    case "machine.join":
      return call.input.cutOff !== true;
    default:
      return true;
  }
}

/**
 * The gate of a kernel op. The map of a viewer who does not read the whole map can lack a Room that the call needs,
 * such as the top Room for `pause.set` or `member.set`: the call is blocked for them, as on the Worker.
 */
export function kernelGate(
  graph: Graph,
  viewer: MemberId,
  call: KernelCall,
  now: number,
  options?: GateOptions,
): Gate {
  if (isPaused(options) && blockedByPause(call))
    return { kind: "deny", label: "Paused", reason: "kitshn is paused." };
  return gateOf(graph, viewer, kernelRequirements(graph, call), now, options);
}

/** Whether a new page in this Room needs a request: for its card, or only for its release. */
export const asksToPublish = (
  graph: Graph,
  viewer: MemberId,
  roomId: RoomId,
  now: number,
  options?: GateOptions,
) => {
  const input = { name: "", roomId, placeId: null, capabilities: {} };
  const release = { ...roomTarget(roomId), level: "control", op: "release.deploy" } as const;
  return [
    kernelGate(graph, viewer, { op: "card.create", input }, now, options),
    gateOf(graph, viewer, [release], now, options),
  ].some(({ kind }) => kind === "ask");
};

/** The gate of a plugin op on one card, such as `compose.logs_live` at `use`. */
export const cardOpGate = (
  graph: Graph,
  viewer: MemberId,
  card: Card,
  level: Level,
  op: string,
  now: number,
  options?: GateOptions,
) => gateOf(graph, viewer, [{ ...cardTarget(card.id), level, op }], now, options);

/** The gate of moving every card of `cards` to `toRoomId`: the worst gate of their `card.move` calls. */
export const moveGate = (
  graph: Graph,
  viewer: MemberId,
  cards: readonly Card[],
  toRoomId: RoomId,
  now: number,
  options?: GateOptions,
): Gate =>
  worstGate(
    cards
      .filter((card) => graph.cards.has(card.id) && card.roomId !== toRoomId)
      .map((card) =>
        kernelGate(graph, viewer, { op: "card.move", input: { cardId: card.id, toRoomId } }, now, options),
      ),
  );

/** The gate of "Make public" or "Turn public off" (`publicCalls`) on every card of `cards`. */
export const publicGate = (
  graph: Graph,
  viewer: MemberId,
  cards: readonly Card[],
  on: boolean,
  now: number,
  options?: GateOptions,
): Gate =>
  worstGate(
    cards
      .filter((card) => graph.cards.has(card.id))
      .flatMap((card) => publicCalls(graph, cardTarget(card.id), on))
      .map((call) => kernelGate(graph, viewer, kernelCall(call), now, options)),
  );

/**
 * How a chip of the matrix diff reads. `same`: the Member keeps the tier with the same grant. `gain` and `lose`: the
 * change gives or takes the tier. `wider`: the tier stays with a weaker gate, more ops or a later end. `narrower`: it
 * stays with a stronger gate, fewer ops or an earlier end. `rise`: the grant stays, and its Wire leaves the card for a
 * Room (Hoist, New Room). `copy`: the grant stays through a copy of the Wire on a new Room.
 */
export type DiffTone = "same" | "gain" | "lose" | "wider" | "narrower" | "rise" | "copy";

/** One Member on one tier of the matrix diff. */
export interface DiffChip {
  readonly key: string;
  readonly tone: DiffTone;
  readonly member: Member;
  readonly level: Level;
  /** The widest Wire that holds the tier after the change, or before it for `lose`. */
  readonly wire: Wire;
  /** The widest Wire that held the tier before the change, for `wider` and `narrower`. */
  readonly was: Wire | null;
  /** The Room that the Wire comes from. null: it sits on the card itself. */
  readonly via: string | null;
  /** The Wire sits on the top Room, which no move changes. */
  readonly top: boolean;
  /** How many of the cards the chip is true for. */
  readonly count: number;
}

/** What a change does to the access of cards, as the tiers of one Access Matrix. */
export interface TierDiff {
  /** How many cards the diff covers. A chip with a lower `count` shows "N of M". */
  readonly total: number;
  readonly tiers: Readonly<Record<Level, readonly DiffChip[]>>;
}

const someChip = (diff: TierDiff, tones: readonly DiffTone[]) =>
  LEVELS.some((level) => diff.tiers[level].some((chip) => tones.includes(chip.tone)));
/** Whether the change gives anyone more: a new tier, a weaker gate, more ops or a later end. */
export const diffWidens = (diff: TierDiff) => someChip(diff, ["gain", "wider"]);
/** Whether the change takes anything from anyone: a tier, or a part of its grant. */
export const diffNarrows = (diff: TierDiff) => someChip(diff, ["lose", "narrower"]);

const onTop = (wire: Wire) => wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID;
const onCard = (wire: Wire) => wire.targetKind === "card";

/** Whether the ops of one grant hold every op of another. `null` is the full level, which only `null` holds. */
const opsHold = (ops: Wire["ops"], other: Wire["ops"]) =>
  ops === null ||
  (other !== null && other.every((op) => ops.some((pattern) => opPatternCovers(pattern, op))));

/** Whether the grant of `wire` gives at least what the grant of `other` gives: ops, passkey, approver, own requests and end. */
export const atLeastAsWide = (wire: Wire, other: Wire) =>
  opsHold(wire.ops, other.ops) &&
  (!wire.needsPasskey || other.needsPasskey) &&
  (wire.asks === null || (wire.asks === other.asks && (wire.self !== false || other.self === false))) &&
  (wire.endsAt === null || (other.endsAt !== null && wire.endsAt >= other.endsAt));

/** Whether the grants of `wires` together give at least what those of `others` give. */
const holdAll = (wires: readonly Wire[], others: readonly Wire[]) =>
  others.every((other) => wires.some((wire) => atLeastAsWide(wire, other)));

/** The Wire with the widest grant, nearest first: the one that says what the Member can do on the tier. */
function widest(wires: readonly Wire[]): Wire {
  const best = wires.find(
    (wire) => !wires.some((other) => atLeastAsWide(other, wire) && !atLeastAsWide(wire, other)),
  );
  const [first] = wires;
  if (first === undefined) throw new Error("widest: no Wire");
  return best ?? first;
}

/**
 * Whether a Wire grants anything, by the rule of `effectiveAudience`: a passkey Wire reaches only a person.
 * Limit: a Wire to a set with no leaf still counts, so the diff shows the same Wires as the editable matrix.
 */
const grantsAny = (graph: Graph, wire: Wire) =>
  !wire.needsPasskey ||
  [...leavesOf(graph, wire.who)].some((leaf) => receivesWire(wire, getLeaf(graph, leaf).verifier));

/** Who holds a tier: the Member of the Wires, or a leaf (`byLeaf`), with the Wires that give it, nearest first. */
type Holders = Map<string, { readonly id: MemberId; readonly wires: Wire[] }>;

/**
 * The active Wires that give each Member each tier on a target, nearest first. The diff compares all of them, because
 * a Member holds the widest grant of the tier and not that of the nearest Wire. By Member, the Wires of the top Room
 * stay out: no move, hoist or new Room changes them. `byLeaf` splits each Wire into the leaves of its Member, as
 * `effectiveAudience` does, and keeps the top Room, since a change of a set changes who holds it.
 */
function tierWires(graph: Graph, target: Target, now: number, byLeaf: boolean): Holders {
  const held: Holders = new Map();
  for (const wire of effectiveWires(graph, target)) {
    if ((!byLeaf && onTop(wire)) || !isActive(wire, now) || !graph.members.has(wire.who)) continue;
    const ids = byLeaf
      ? [...leavesOf(graph, wire.who)].filter((leaf) => receivesWire(wire, getLeaf(graph, leaf).verifier))
      : grantsAny(graph, wire)
        ? [wire.who]
        : [];
    for (const id of ids) {
      const key = `${id} ${wire.level}`;
      const found = held.get(key);
      if (found) found.wires.push(wire);
      else held.set(key, { id, wires: [wire] });
    }
  }
  return held;
}

const viaOf = (graph: Graph, wire: Wire) => (onCard(wire) ? null : targetName(graph, asTarget(wire)));

/**
 * The matrix diff of `cards` between `graph` and `after`, the same graph with the change applied. Each Member shows
 * once per tier, with the widest Wire that holds it. A tier that stays reads `wider` or `narrower` when its grants
 * change; a change that is both reads `wider`, so nobody takes it for harmless. The Wires of the top Room come last
 * and never change: no move, hoist or new Room touches them.
 */
export const tierDiff = (graph: Graph, after: Graph, cards: readonly Card[], now: number): TierDiff =>
  targetsDiff(
    graph,
    after,
    cards.map((card) => cardTarget(card.id)),
    now,
    false,
  );

/**
 * `tierDiff` over any targets: cards, or a Room that holds no card. `byLeaf` shows each leaf on its own (a change of
 * a set or a deleted Member), and names the set of an inherited grant as its `via`.
 */
function targetsDiff(
  graph: Graph,
  after: Graph,
  targets: readonly Target[],
  now: number,
  byLeaf: boolean,
): TierDiff {
  const chips = new Map<string, DiffChip>();
  const add = (chip: Omit<DiffChip, "key" | "count" | "was"> & { readonly was?: Wire }, id: string) => {
    // A view gives nobody access, so it is news only where its own reach changes.
    if (chip.tone === "same" && isView(chip.member)) return;
    const key = `${chip.tone} ${chip.level} ${id}`;
    const seen = chips.get(key);
    chips.set(key, seen ? { ...seen, count: seen.count + 1 } : { was: null, ...chip, key, count: 1 });
  };
  const via = (from: Graph, id: MemberId, wire: Wire) =>
    byLeaf && wire.who !== id ? memberName(from, wire.who) : viaOf(from, wire);
  for (const target of targets) {
    const before = tierWires(graph, target, now, byLeaf);
    const next = tierWires(after, target, now, byLeaf);
    for (const [key, { id, wires: held }] of before) {
      const was = widest(held);
      const holds = next.get(key)?.wires;
      const member = graph.members.get(id);
      if (member === undefined) continue;
      const top = byLeaf && onTop(was);
      if (holds === undefined) {
        add({ tone: "lose", member, level: was.level, wire: was, via: via(graph, id, was), top }, key);
        continue;
      }
      const is = widest(holds);
      const chip = { member, level: is.level, wire: is, via: via(after, id, is), top: byLeaf && onTop(is) };
      if (!holdAll(held, holds)) add({ ...chip, tone: "wider", was }, key);
      else if (!holdAll(holds, held)) add({ ...chip, tone: "narrower", was }, key);
      else if (onCard(was) && !onCard(is)) add({ ...chip, tone: "rise" }, key);
      else if (is.targetKind === "room" && !graph.rooms.has(is.targetId)) add({ ...chip, tone: "copy" }, key);
      else add({ ...chip, tone: "same" }, key);
    }
    for (const [key, { id, wires: holds }] of next) {
      const is = widest(holds);
      const member = after.members.get(id);
      if (before.has(key) || member === undefined) continue;
      add(
        {
          tone: "gain",
          member,
          level: is.level,
          wire: is,
          via: via(after, id, is),
          top: byLeaf && onTop(is),
        },
        key,
      );
    }
    if (byLeaf) continue;
    for (const wire of effectiveWires(after, target)) {
      const member = after.members.get(wire.who);
      if (!onTop(wire) || !isActive(wire, now) || member === undefined) continue;
      add({ tone: "same", member, level: wire.level, wire, via: viaOf(after, wire), top: true }, wire.id);
    }
  }
  const all = [...chips.values()];
  const tier = (level: Level) => [
    ...all.filter((chip) => chip.level === level && !chip.top),
    ...all.filter((chip) => chip.level === level && chip.top),
  ];
  return { total: targets.length, tiers: { control: tier("control"), use: tier("use"), view: tier("view") } };
}

/**
 * The matrix diff of a change of Wires on one target, such as a new Wire: the cards that the target holds, or the
 * target itself for a Room with no card (`empty`), whose future cards inherit the change. `graph` and `after` are the
 * graphs before and after the change. `byLeaf`: one chip per leaf, for a change of a set or a deleted Member.
 */
export function wireTargetDiff(
  graph: Graph,
  after: Graph,
  target: Target,
  now: number,
  byLeaf = false,
): { readonly diff: TierDiff; readonly empty: boolean } {
  const cards =
    target.targetKind === "card"
      ? [target]
      : cardsInside(after, target.targetId).map((card) => cardTarget(card.id));
  const empty = cards.length === 0;
  return { diff: targetsDiff(graph, after, empty ? [target] : cards, now, byLeaf), empty };
}

/** `graph` with the cards changed: indexes stay valid while no Wire, Member or Room changes. */
const withCards = (graph: Graph, change: (card: Card) => Card, cards: readonly Card[]): Graph => {
  const next = new Map(graph.cards);
  for (const card of cards) next.set(card.id, change(card));
  return { ...graph, cards: next };
};

/**
 * The matrix diff of moving `cards` to `toRoomId`. A card that is there already counts with no change, so a diff of
 * several cards covers all of them. A card that enters Private loses its direct Wires (apply.ts).
 */
export function moveDiff(graph: Graph, cards: readonly Card[], toRoomId: RoomId, now: number): TierDiff {
  const known = cards.filter((card) => graph.cards.has(card.id));
  const moving = known.filter((card) => card.roomId !== toRoomId);
  const moved = withCards(graph, (card) => ({ ...card, roomId: toRoomId }), moving);
  if (toRoomId !== PRIVATE_ROOM_ID) return tierDiff(graph, moved, known, now);
  const wiresOn = new Map(graph.wiresOn);
  for (const card of moving) wiresOn.delete(targetKey(cardTarget(card.id)));
  return tierDiff(graph, { ...moved, wiresOn }, known, now);
}

/** The matrix diff of moving the Folder `folder` under `toParentRoomId`: its cards inherit the new parent. */
export function folderMoveDiff(graph: Graph, folder: Room, toParentRoomId: RoomId, now: number): TierDiff {
  const rooms = new Map(graph.rooms);
  rooms.set(folder.id, { ...folder, parentRoomId: toParentRoomId });
  const cards = [...graph.cards.values()].filter((card) => card.roomId === folder.id);
  return tierDiff(graph, { ...graph, rooms }, cards, now);
}
