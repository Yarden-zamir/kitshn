// What an action does before it runs: the gate of the one rule for the viewer, and the access that a move or a
// `public` change gains or loses. Pure and synchronous: it runs `evaluateRule` and `effectiveAudience` of the core,
// so the preview and the kernel cannot disagree (docs/v3/architecture.md section 2.2).
import {
  LEVELS,
  PRIVATE_ROOM_ID,
  adminCard,
  asTarget,
  atLeast,
  cardTarget,
  covers,
  effectiveAudience,
  effectiveWires,
  evaluateRule,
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
import { directWires } from "./model.ts";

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

/**
 * The passkey Wire that the rule needs: the Wire of the first requirement that fails without a passkey, or full
 * `control` on admin when a failing requirement has no passkey Wire of its own (admin then covers the whole call).
 */
function passkeyWire(graph: Graph, viewer: MemberId, requirements: readonly Requirement[], now: number) {
  const fullOnly = (grant: Grant) => grant.asks === null && grant.needsPasskey;
  let first: Wire | undefined;
  for (const requirement of requirements) {
    if (myGrants(graph, viewer, requirement, false, now).some((grant) => grant.asks === null)) continue;
    const wire = wireOf(graph, myGrants(graph, viewer, requirement, true, now).find(fullOnly));
    if (wire === undefined) return adminPasskeyWire(graph, viewer, now);
    first ??= wire;
  }
  return first ?? adminPasskeyWire(graph, viewer, now);
}

function adminPasskeyWire(graph: Graph, viewer: MemberId, now: number) {
  const admin = adminCard(graph);
  if (admin === null) return undefined;
  const full: Requirement = { ...cardTarget(admin.id), level: "control", op: null };
  return wireOf(
    graph,
    myGrants(graph, viewer, full, true, now).find((grant) => grant.asks === null && grant.needsPasskey),
  );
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
 * The gate of a kernel op. The map of a non-admin holds no admin card, so an admin-only call (such as `pause.set`
 * or `member.set`) is blocked for them, as on the Worker.
 */
export function kernelGate(
  graph: Graph,
  viewer: MemberId,
  call: KernelCall,
  now: number,
  options?: GateOptions,
): Gate {
  if (isPaused(options) && blockedByPause(call)) return { kind: "deny", reason: "kitshn is paused." };
  if (adminCard(graph) === null && needsAdmin(graph, call))
    return { kind: "deny", reason: "Needs control on admin." };
  return gateOf(graph, viewer, kernelRequirements(graph, call), now, options);
}

/** The calls whose requirements name the admin card (kernelRequirements of the core). */
function needsAdmin(graph: Graph, call: KernelCall): boolean {
  const isPrivate = (roomId: RoomId) => roomId === PRIVATE_ROOM_ID;
  switch (call.op) {
    case "member.set":
    case "pause.set":
    case "room.turn_into_room":
      return true;
    case "card.create":
    case "room.rename":
    case "room.set_public":
    case "room.delete":
      return isPrivate(call.input.roomId);
    case "room.create":
      return call.input.parentRoomId === null || isPrivate(call.input.parentRoomId);
    case "room.move":
      return isPrivate(call.input.toParentRoomId);
    default:
      return false;
  }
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

/** One Member whose highest level changes on at least one card. null: no level. */
export interface LevelChange {
  readonly member: Member;
  readonly before: Level | null;
  readonly after: Level | null;
}

export interface AccessDiff {
  /** Members that reach higher after the change. */
  readonly gained: readonly LevelChange[];
  /** Members that reach lower, or not at all, after the change. */
  readonly lost: readonly LevelChange[];
  /** Cards that turn public (Everyone, view). */
  readonly gainsPublic: readonly Card[];
  /** Cards that stop being public. */
  readonly losesPublic: readonly Card[];
  /** Cards that stay public because their own `public` is on. */
  readonly ownPublic: readonly Card[];
  /** The active Wires directly on the cards after the change: they move with them, so their access stays. */
  readonly keptDirect: readonly Wire[];
}

export const changesAccess = (diff: AccessDiff) =>
  diff.gained.length + diff.lost.length + diff.gainsPublic.length + diff.losesPublic.length > 0;

/** The highest level of each Wire Member on a target. */
function levelsOn(graph: Graph, target: Target, now: number): Map<MemberId, Level> {
  const levels = new Map<MemberId, Level>();
  for (const wire of effectiveWires(graph, target)) {
    if (!isActive(wire, now)) continue;
    const had = levels.get(wire.who);
    if (had === undefined || !atLeast(had, wire.level)) levels.set(wire.who, wire.level);
  }
  return levels;
}

const rank = (level: Level | null) => (level === null ? -1 : LEVELS.indexOf(level));

/**
 * The access diff of `cards` between `graph` and `after`, the same graph with the change applied. A Member that
 * gains on one card and loses on another shows in both lists.
 */
export function accessDiff(graph: Graph, after: Graph, cards: readonly Card[], now: number): AccessDiff {
  const gained = new Map<MemberId, LevelChange>();
  const lost = new Map<MemberId, LevelChange>();
  const gainsPublic: Card[] = [];
  const losesPublic: Card[] = [];
  const ownPublic: Card[] = [];
  const keptDirect: Wire[] = [];
  for (const card of cards) {
    const target = cardTarget(card.id);
    const before = levelsOn(graph, target, now);
    const next = levelsOn(after, target, now);
    for (const id of new Set([...before.keys(), ...next.keys()])) {
      const member = graph.members.get(id);
      if (member === undefined) continue;
      const change = { member, before: before.get(id) ?? null, after: next.get(id) ?? null };
      const step = rank(change.after) - rank(change.before);
      if (step === 0) continue;
      const into = step > 0 ? gained : lost;
      const seen = into.get(id);
      // Across cards, keep the widest change of each Member.
      if (seen === undefined || Math.abs(step) > Math.abs(rank(seen.after) - rank(seen.before)))
        into.set(id, change);
    }
    const was = isPublic(graph, target);
    const is = isPublic(after, target);
    if (!was && is) gainsPublic.push(card);
    if (was && !is) losesPublic.push(card);
    if (was && is && (after.cards.get(card.id)?.public ?? false)) ownPublic.push(card);
    keptDirect.push(...directWires(after, target).filter((wire) => isActive(wire, now)));
  }
  const byName = (a: LevelChange, b: LevelChange) => a.member.name.localeCompare(b.member.name);
  return {
    gained: [...gained.values()].toSorted(byName),
    lost: [...lost.values()].toSorted(byName),
    gainsPublic,
    losesPublic,
    ownPublic,
    keptDirect,
  };
}

/** `graph` with the cards changed: indexes stay valid while no Wire, Member or Room changes. */
const withCards = (graph: Graph, change: (card: Card) => Card, cards: readonly Card[]): Graph => {
  const next = new Map(graph.cards);
  for (const card of cards) next.set(card.id, change(card));
  return { ...graph, cards: next };
};

/** The access diff of moving `cards` to `toRoomId`. A card that enters Private loses its direct Wires (apply.ts). */
export function moveDiff(graph: Graph, cards: readonly Card[], toRoomId: RoomId, now: number): AccessDiff {
  const moving = cards.filter((card) => graph.cards.has(card.id) && card.roomId !== toRoomId);
  const moved = withCards(graph, (card) => ({ ...card, roomId: toRoomId }), moving);
  if (toRoomId !== PRIVATE_ROOM_ID) return accessDiff(graph, moved, moving, now);
  const wiresOn = new Map(graph.wiresOn);
  for (const card of moving) wiresOn.delete(targetKey(cardTarget(card.id)));
  return accessDiff(graph, { ...moved, wiresOn }, moving, now);
}

/** The access diff of turning `public` on or off for `cards`. */
export const publicDiff = (graph: Graph, cards: readonly Card[], on: boolean, now: number) =>
  accessDiff(
    graph,
    withCards(graph, (card) => ({ ...card, public: on }), cards),
    cards,
    now,
  );

/** The access diff of moving the Folder `folder` under `toParentRoomId`: its cards inherit the new parent. */
export function folderMoveDiff(graph: Graph, folder: Room, toParentRoomId: RoomId, now: number): AccessDiff {
  const rooms = new Map(graph.rooms);
  rooms.set(folder.id, { ...folder, parentRoomId: toParentRoomId });
  const cards = [...graph.cards.values()].filter((card) => card.roomId === folder.id);
  return accessDiff(graph, { ...graph, rooms }, cards, now);
}
