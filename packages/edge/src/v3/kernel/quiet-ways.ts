// How the question to the person at the page stops coming (`access/person-at-page`): shares for the same view without it, the
// smallest first. Only what this person may share without asking anybody, and each says all that it allows.
import {
  type Asks,
  type CardId,
  evaluateRule,
  type Graph,
  grantsOn,
  holdsGrant,
  isActive,
  KITSHN_ROOM_ID,
  mayDoIn,
  PRIVATE_ROOM_ID,
  type QuietWay,
  type Requirement,
  roomTarget,
  type RoomId,
  type Target,
  targetKey,
  AT_PAGE,
  asTarget,
  coversScope,
  canonicalJson,
} from "@kitshn/core";
import { cardTitle } from "./graph.ts";
import { seesTarget } from "./state.ts";
import type { Through } from "./acting.ts";

type Quiet = QuietWay["wires"][number];

/** Its name for a sentence to whoever sees it. */
export const placeName = (graph: Graph, on: Target): string => {
  if (on.targetKind === "room")
    return on.targetId === KITSHN_ROOM_ID
      ? "all of kitshn"
      : (graph.rooms.get(on.targetId)?.name ?? on.targetId);
  const card = graph.cards.get(on.targetId);
  return card ? cardTitle(card) : on.targetId;
};

/** All that these shares let it do without asking, in the words that follow "Without asking, it may". */
function says(graph: Graph, wires: readonly Quiet[]): readonly string[] {
  const alike = Map.groupBy(wires, ({ level, ops, needsPasskey }) =>
    canonicalJson([level, ops, needsPasskey]),
  );
  return [...alike.values()].map((each) => {
    const { level, ops, needsPasskey } = each[0]!;
    const on = each.map((wire) => ({ kind: wire.targetKind, name: placeName(graph, asTarget(wire)) }));
    const places = on.map(({ name }) => name).join(" and ");
    const does =
      ops === null
        ? {
            view: `look at ${places}`,
            use: `use ${places} as you may`,
            control: `do anything with ${places} that you may do`,
          }[level]
        : ops.map((op) => mayDoIn(op, on)).join(", ");
    return does + (needsPasskey ? ", with your passkey" : "");
  });
}

export function quietWays(
  graph: Graph,
  { memberId, view }: Pick<Through, "memberId" | "view">,
  requirements: readonly Requirement[],
  now: number,
): readonly QuietWay[] {
  const who = view ?? memberId;
  /** The share that asks for this. */
  const asking = (need: Requirement) =>
    grantsOn(graph, need, now).find(
      (grant) =>
        grant.leafId === who && grant.asks === (AT_PAGE as Asks) && coversScope(grant, need.level, need.op),
    );
  const asked = requirements.filter((need) => asking(need) !== undefined);
  if (asked.length === 0) return [];
  const without = (on: Target, { level, op }: Requirement, need: Requirement): Quiet => {
    const grant = asking(need)!;
    const { endsAt, needsPasskey } = grant;
    const wire = { ...on, who, level, ops: op === null ? null : [op], needsPasskey, endsAt };
    // The same share again takes the place of the one that asks, so none of two stays behind.
    const twin = [...graph.wires.values()].find(
      (each) =>
        each.who === who &&
        each.asks === AT_PAGE &&
        each.level === level &&
        targetKey(asTarget(each)) === targetKey(on) &&
        canonicalJson(each.ops) === canonicalJson(wire.ops),
    );
    return { ...wire, wireId: twin?.id ?? null };
  };
  const roomOf = (need: Requirement): Target | null => {
    if (need.targetKind === "room") return asTarget(need);
    const roomId = graph.cards.get(need.targetId as CardId)?.roomId;
    return roomId === undefined || roomId === PRIVATE_ROOM_ID ? null : roomTarget(roomId as RoomId);
  };
  const here = asked.map((need) => without(asTarget(need), need, need));
  const rooms = asked.map((need) => {
    const room = roomOf(need);
    return room && without(room, need, need);
  });
  const whole = asked.flatMap((need) => {
    const { wireId } = asking(need)!.source;
    const wire = graph.wires.get(wireId);
    if (!wire || !isActive(wire, now)) return [];
    const { level, ops, needsPasskey, endsAt } = wire;
    return [{ ...asTarget(wire), who, level, ops, needsPasskey, endsAt, wireId }];
  });
  /** This person may share it, at once or after their passkey. */
  const mayShare = (wire: Quiet) =>
    seesTarget(graph, memberId, asTarget(wire), now) &&
    evaluateRule(
      graph,
      {
        caller: memberId,
        passkey: true,
        requirements: [{ ...asTarget(wire), level: "control", op: "wire.set" }],
      },
      now,
    ).verdict === "run" &&
    holdsGrant(graph, memberId, true, { ...wire, asks: null }, now);
  const seen = new Set<string>();
  return [here, rooms, whole].flatMap((wires) => {
    const all = wires.filter((wire) => wire !== null);
    const unique = [
      ...new Map(all.map((wire) => [targetKey(asTarget(wire)) + JSON.stringify(wire.ops), wire])).values(),
    ];
    const key = JSON.stringify(unique.map(({ wireId: _wireId, ...wire }) => wire));
    if (all.length < wires.length || seen.has(key) || !unique.every(mayShare)) return [];
    seen.add(key);
    return [{ says: says(graph, unique), wires: unique }];
  });
}
