// What an action does before it runs: the gate of the one rule for the viewer, and the matrix diff of the access
// that a move, a hoist or a new Room gains or loses. Pure and synchronous: it runs `evaluateRule` and `effectiveAudience` of the core,
// so the preview and the kernel cannot disagree (docs/v3/architecture.md section 2.2).
import {
  KITSHN_ROOM_ID,
  LEVELS,
  PRIVATE_ROOM_ID,
  asTarget,
  cardTarget,
  covers,
  effectiveAudience,
  effectiveWires,
  evaluateRule,
  inheritanceChain,
  isActive,
  isPublic,
  kernelRequirements,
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
} from "@kitshn/core/client";
import { cardFace } from "./face.ts";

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
  /** Current pause mode (`snapshot.pauseMode`). Pause and lockdown refuse widening moves, public-on, and new Asks. */
  readonly pauseMode?: PauseMode;
}

const isPaused = (options?: GateOptions) => options?.pauseMode !== undefined && options.pauseMode !== "off";

/** A batch waits on its worst gate: a block stops it, an Ask waits on a person, a passkey is one confirm. */
const SEVERITY: Record<GateKind, number> = { allow: 0, passkey: 1, ask: 2, deny: 3 };
export const worstGate = (gates: readonly Gate[]): Gate =>
  gates.reduce((worst, gate) => (SEVERITY[gate.kind] > SEVERITY[worst.kind] ? gate : worst), ALLOW);

const memberName = (graph: Graph, id: MemberId) => graph.members.get(id)?.name ?? id;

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
  const verdict = evaluateRule(graph, { caller: viewer, passkey: false, requirements }, now);
  if (verdict.verdict === "run") return ALLOW;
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
    const approverName = memberName(graph, approver);
    return {
      kind: "ask",
      ...via(graph, wire),
      approverName,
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
  return relax({ kind: "deny", reason: `Needs ${needs.join(", ")}.` });
}

/** Whether `call` widens access in a way that Pause and Lockdown refuse (kernel `op.ts`). */
function blockedByPause(call: KernelCall): boolean {
  switch (call.op) {
    case "card.move":
      return call.input.toRoomId !== PRIVATE_ROOM_ID;
    case "room.move":
      return call.input.toParentRoomId !== PRIVATE_ROOM_ID;
    case "card.set_public":
    case "room.set_public":
      return call.input.public;
    default:
      return false;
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
  const requirements = kernelRequirements(graph, call);
  const absent = requirements.find((need) => need.targetKind === "room" && !graph.rooms.has(need.targetId));
  if (absent !== undefined) return { kind: "deny", reason: `Needs control on ${absent.targetId}.` };
  return gateOf(graph, viewer, requirements, now, options);
}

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

/** The gate of turning `public` on or off for every card of `cards`. */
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
      .filter((card) => graph.cards.has(card.id) && card.public !== on)
      .map((card) =>
        kernelGate(
          graph,
          viewer,
          { op: "card.set_public", input: { cardId: card.id, public: on } },
          now,
          options,
        ),
      ),
  );

/**
 * How a chip of the matrix diff reads. `same`: the Member keeps the tier. `gain` and `lose`: the change gives or
 * takes it. `rise`: the tier stays, and its Wire leaves the card for a Room (Hoist, New Room). `copy`: the tier stays
 * through a copy of the Wire on a new Room.
 */
export type DiffTone = "same" | "gain" | "lose" | "rise" | "copy";

/** One Member on one tier of the matrix diff. */
export interface DiffChip {
  readonly key: string;
  readonly tone: DiffTone;
  /** null: Everyone (`public`). */
  readonly member: Member | null;
  readonly level: Level;
  /** The Wire that holds the tier after the change, or before it for `lose`. null for Everyone. */
  readonly wire: Wire | null;
  /** The Room that the Wire or `public` comes from. null: it sits on the card itself. */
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

export const changesAccess = (diff: TierDiff) =>
  LEVELS.some((level) => diff.tiers[level].some((chip) => chip.tone === "gain" || chip.tone === "lose"));

const onTop = (wire: Wire) => wire.targetKind === "room" && wire.targetId === KITSHN_ROOM_ID;
const onCard = (wire: Wire) => wire.targetKind === "card";

/** The active Wire that gives each Member each tier on a card, nearest first, without the Wires of the top Room. */
function tierWires(graph: Graph, target: Target, now: number): Map<string, Wire> {
  const held = new Map<string, Wire>();
  for (const wire of effectiveWires(graph, target)) {
    if (onTop(wire) || !isActive(wire, now)) continue;
    const key = `${wire.who} ${wire.level}`;
    if (!held.has(key)) held.set(key, wire);
  }
  return held;
}

const viaOf = (graph: Graph, wire: Wire) => (onCard(wire) ? null : targetName(graph, asTarget(wire)));

/** The Room above `target` that makes it public, or null when its own `public` does. */
function publicVia(graph: Graph, target: Target): string | null {
  const room = inheritanceChain(graph, target)
    .slice(1)
    .find((link) => link.targetKind === "room" && graph.rooms.get(link.targetId)?.public === true);
  return room === undefined ? null : targetName(graph, room);
}

/**
 * The matrix diff of `cards` between `graph` and `after`, the same graph with the change applied. Each Member shows
 * once per tier, with the Wire that holds it. The Wires of the top Room come last and never change: no move, hoist
 * or new Room touches them.
 */
export function tierDiff(graph: Graph, after: Graph, cards: readonly Card[], now: number): TierDiff {
  const chips = new Map<string, DiffChip>();
  const add = (chip: Omit<DiffChip, "key" | "count">, id: string) => {
    const key = `${chip.tone} ${chip.level} ${id}`;
    const seen = chips.get(key);
    chips.set(key, seen ? { ...seen, count: seen.count + 1 } : { ...chip, key, count: 1 });
  };
  for (const card of cards) {
    const target = cardTarget(card.id);
    const before = tierWires(graph, target, now);
    const next = tierWires(after, target, now);
    for (const [key, was] of before) {
      const is = next.get(key);
      const member = graph.members.get(was.who);
      if (member === undefined) continue;
      if (is === undefined) {
        add({ tone: "lose", member, level: was.level, wire: was, via: viaOf(graph, was), top: false }, key);
        continue;
      }
      const tone: DiffTone =
        onCard(was) && !onCard(is)
          ? "rise"
          : is.targetKind === "room" && !graph.rooms.has(is.targetId)
            ? "copy"
            : "same";
      add({ tone, member, level: is.level, wire: is, via: viaOf(after, is), top: false }, key);
    }
    for (const [key, is] of next) {
      const member = after.members.get(is.who);
      if (before.has(key) || member === undefined) continue;
      add({ tone: "gain", member, level: is.level, wire: is, via: viaOf(after, is), top: false }, key);
    }
    const was = isPublic(graph, target);
    const is = isPublic(after, target);
    if (was || is) {
      const tone: DiffTone = was && is ? "same" : is ? "gain" : "lose";
      const via = is ? publicVia(after, target) : publicVia(graph, target);
      add({ tone, member: null, level: "view", wire: null, via, top: false }, "everyone");
    }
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
  return { total: cards.length, tiers: { control: tier("control"), use: tier("use"), view: tier("view") } };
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
