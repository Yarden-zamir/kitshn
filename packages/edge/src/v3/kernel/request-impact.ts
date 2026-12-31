// What a request does to people, in the words of the review of a share (`impactOf`).
import {
  buildGraph,
  asTarget,
  type Graph,
  GraphError,
  type Grant,
  inheritanceChain,
  INITIAL_VERIFICATION_AGE_MS,
  leavesOf,
  normalizeWireRequirements,
  type PolicyWire,
  canonicalJson,
  type Target,
  targetKey,
  type Wire,
  type WireRequirement,
} from "@kitshn/core";
import { givesOf, impactOf, type Names, type ReviewGraphs } from "../sharing/impact.ts";
import { reviewGraphs } from "../sharing/review-graphs.ts";
import { combinedRequirements, reviewGraph } from "./graph.ts";

/** What the readers may not see decides too, such as an address of a person. So kitshn compares its own maps. */
export interface Real {
  readonly before: Graph;
  readonly after: Graph | undefined;
  /** How long a passkey counts here. */
  readonly ageMs: number;
  /** Whether everybody who reads it sees all shares. */
  readonly whole: boolean;
}
interface NewWire {
  readonly wire: Wire;
  readonly requirements?: readonly WireRequirement[] | undefined;
}
const requirementsIn = (graph: Graph, { id }: Wire) => {
  const requirements = combinedRequirements(graph, id);
  return requirements ? { requirements } : {};
};
/** A map as the review of shares takes it. `without`: a share that goes. `more`: one that comes. */
function side(real: Graph, shown: Graph, ageMs: number, without?: string, more?: NewWire): ReviewGraphs {
  const add = (wires: readonly Wire[]) => [
    ...wires.filter(({ id }) => id !== without && id !== more?.wire.id),
    ...(more ? [more.wire] : []),
  ];
  const review = reviewGraph(real);
  const entities = { rooms: [...review.rooms.values()], cards: [...review.cards.values()] };
  const wires = add([...review.wires.values()]).map((wire): PolicyWire => {
    const rows = wire.id === more?.wire.id ? more.requirements : combinedRequirements(real, wire.id);
    if (rows === undefined) return wire;
    const { asks: _, needsPasskey: __, ...scope } = wire;
    return { ...scope, requirements: rows } as PolicyWire;
  });
  const { projection } = reviewGraphs({ ...entities, members: [...review.members.values()], wires }, ageMs);
  const map = reviewGraph(shown);
  const display =
    without === undefined && more === undefined
      ? map
      : buildGraph({
          rooms: [...map.rooms.values()],
          cards: [...map.cards.values()],
          members: [...map.members.values()],
          wires: add([...map.wires.values()]),
        });
  return { projection, display };
}

/** What a share that comes, changes or goes does to people. */
export function wireImpact(
  shown: Graph,
  { before, ageMs, whole }: Real,
  old: Wire | undefined,
  more: NewWire | undefined,
  now: number,
  names: Names,
) {
  let after: ReviewGraphs;
  try {
    after = side(before, shown, ageMs, old?.id, more);
  } catch (error) {
    // It names somebody or something that is not here. The call itself says so.
    if (error instanceof GraphError) return [];
    throw error;
  }
  const roots = [old, more?.wire].flatMap((wire): Target[] => (wire ? [wire] : []));
  return impactOf(
    side(before, shown, ageMs),
    after,
    [...new Map(roots.map((on) => [targetKey(on), on])).values()],
    new Set([old?.id, more?.wire.id].filter((id) => id !== undefined)),
    now,
    names,
    {
      edited: more?.wire.id ?? null,
      // The line about the share itself says this for the one whom it names.
      said:
        more && !old
          ? { who: more.wire.who, was: null, is: givesOf(more.wire) }
          : old && !more
            ? { who: old.who, was: givesOf(old), is: null }
            : null,
      whole,
    },
  ).lines;
}

/** What another time for a passkey does to people: each share that follows it can open more or less. */
export function ageImpact(
  shown: Graph,
  { before, ageMs, whole }: Real,
  nextMs: number,
  now: number,
  names: Names,
) {
  const follow = [...reviewGraph(before).wires.values()].filter((wire) =>
    normalizeWireRequirements({ ...wire, ...requirementsIn(before, wire) } as PolicyWire).some(
      (row) => row.kind === "verification" && row.maxAgeMs === null,
    ),
  );
  return impactOf(
    side(before, shown, ageMs),
    side(before, shown, nextMs),
    [...new Map(follow.map((wire) => [targetKey(wire), asTarget(wire)])).values()],
    new Set(follow.map(({ id }) => id)),
    now,
    names,
    { edited: null, said: null, whole },
  ).lines;
}

/** What a change of the map does to people at the places that it changes. */
export function mapImpact(
  shown: readonly [Graph, Graph],
  { before, after = shown[1], ageMs, whole }: Real,
  changed: readonly Target[],
  now: number,
  names: Names,
  skip: (grant: Grant) => boolean,
) {
  const is = (graph: Graph, on: Target) =>
    on.targetKind === "room" ? graph.rooms.has(on.targetId) : graph.cards.has(on.targetId);
  /** The shares that count at a place, each with its terms and whom it reaches. */
  const shares = (graph: Graph, on: Target, direct: boolean) =>
    new Map(
      (is(graph, on) ? (direct ? [on] : inheritanceChain(graph, on)) : [])
        .flatMap((each) => graph.wiresOn.get(targetKey(each)) ?? [])
        .map((wire) => [
          wire.id,
          canonicalJson([
            wire,
            combinedRequirements(graph, wire.id) ?? null,
            [...leavesOf(graph, wire.who)].sort(),
          ]),
        ]),
    );
  const affected = new Set<string>();
  for (const on of changed) {
    // What the Room of a deleted Card gives stays, and a new Room opens nothing yet.
    const direct = !is(shown[1], on) || (!is(shown[0], on) && on.targetKind === "room");
    const [had, has] = [shares(shown[0], on, direct), shares(shown[1], on, direct)];
    for (const id of new Set([...had.keys(), ...has.keys()]))
      if (had.get(id) !== has.get(id)) affected.add(id);
  }
  return impactOf(
    side(before, shown[0], ageMs),
    side(after, shown[1], ageMs),
    changed,
    affected,
    now,
    names,
    { edited: null, said: null, moves: true, skip, whole },
  ).lines;
}

/** Without the maps of kitshn, such as in the demo: what the readers see is all there is. */
export const asShown = (before: Graph, after?: Graph): Real => ({
  before,
  after,
  ageMs: INITIAL_VERIFICATION_AGE_MS,
  whole: true,
});
