// What a request does to people, in the words of the review of a share (`impactOf`).
import {
  type AskLine,
  asTarget,
  buildGraph,
  canonicalJson,
  cardHostnames,
  cardPort,
  cardTarget,
  EVERYONE_MEMBER_ID,
  type Graph,
  GraphError,
  type Grant,
  inheritanceChain,
  isActive,
  KERNEL_SETS,
  INITIAL_VERIFICATION_AGE_MS,
  leavesOf,
  line,
  machinePlace,
  type MemberId,
  normalizeWireRequirements,
  type PolicyWire,
  roomTarget,
  type Target,
  targetKey,
  type Wire,
  type WireRequirement,
  workloadDriver,
} from "@kitshn/core";
import { givesOf, impactOf, type Names, type ReviewGraphs } from "../sharing/impact.ts";
import { impactTargets, reviewGraphs } from "../sharing/review-graphs.ts";
import { combinedRequirements, reviewGraph, withShares } from "./graph.ts";

/** What the readers may not see decides too, such as an address of a person. So kitshn compares its own maps. */
export interface Real {
  readonly before: Graph;
  readonly after: Graph | undefined;
  /** How long a passkey counts here. */
  readonly ageMs: number;
  /** The shares that everybody who reads it sees. Missing: all of them. */
  readonly sees?: ((id: string) => boolean) | undefined;
}
/**
 * What a text about these shares may use: they themselves, and the ones that its readers see. So nothing in it, and
 * nothing that it leaves out, tells of a share that they do not see.
 */
export const asSeen = ({ sees }: Real, affected: ReadonlySet<string>) =>
  sees === undefined
    ? (graph: Graph) => graph
    : (graph: Graph) => withShares(graph, (id) => affected.has(id) || sees(id));
/** At each loss for such readers, whether it is so or not. */
export const MAY_STILL = line.change(
  "Whoever loses this may still have access in a way that you cannot see.",
);
const said = ({ sees }: Real, { lines, loses }: ReturnType<typeof impactOf>): readonly AskLine[] =>
  loses && sees !== undefined ? [...lines, MAY_STILL] : lines;
interface NewWire {
  readonly wire: Wire;
  readonly requirements?: readonly WireRequirement[] | undefined;
}
/** A share as the policy reads it: with its rows, or in its plain form. */
function policyWire(wire: Wire, rows: readonly WireRequirement[] | undefined): PolicyWire {
  if (rows === undefined) return wire;
  const { asks: _, needsPasskey: __, ...scope } = wire;
  return { ...scope, requirements: rows } as PolicyWire;
}
/** A map as the review of shares takes it. `without`: a share that goes. `more`: one that comes. */
function side(real: Graph, shown: Graph, ageMs: number, without?: string, more?: NewWire): ReviewGraphs {
  const add = (wires: readonly Wire[]) => [
    ...wires.filter(({ id }) => id !== without && id !== more?.wire.id),
    ...(more ? [more.wire] : []),
  ];
  const review = reviewGraph(real);
  const entities = { rooms: [...review.rooms.values()], cards: [...review.cards.values()] };
  const wires = add([...review.wires.values()]).map((wire) =>
    policyWire(wire, wire.id === more?.wire.id ? more.requirements : combinedRequirements(real, wire.id)),
  );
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
  real: Real,
  old: Wire | undefined,
  more: NewWire | undefined,
  now: number,
  names: Names,
) {
  const affected = new Set([old?.id, more?.wire.id].filter((id) => id !== undefined));
  const [before, seen] = [real.before, shown].map(asSeen(real, affected)) as [Graph, Graph];
  let after: ReviewGraphs;
  try {
    after = side(before, seen, real.ageMs, old?.id, more);
  } catch (error) {
    // It names somebody or something that is not here. The call itself says so.
    if (error instanceof GraphError) return { lines: [], addresses: false };
    throw error;
  }
  const roots = [old, more?.wire].flatMap((wire): Target[] => (wire ? [wire] : []));
  const impact = impactOf(side(before, seen, real.ageMs), after, distinct(roots), affected, now, names, {
    edited: more?.wire.id ?? null,
    // The line about the share itself says this for the one whom it names.
    said:
      more && !old
        ? { who: more.wire.who, was: null, is: givesOf(more.wire) }
        : old && !more
          ? { who: old.who, was: givesOf(old), is: null }
          : null,
  });
  return { lines: said(real, impact), addresses: impact.addresses };
}
const distinct = (targets: readonly Target[]) => [
  ...new Map(targets.map((on) => [targetKey(on), on])).values(),
];

/** The shares that a passkey opens for as long as the setting says. */
const followers = (graph: Graph) =>
  [...reviewGraph(graph).wires.values()].filter((wire) =>
    normalizeWireRequirements(policyWire(wire, combinedRequirements(graph, wire.id))).some(
      (row) => row.kind === "verification" && row.maxAgeMs === null,
    ),
  );
/** What another time for a passkey does to people: each share that follows it can open more or less. */
export function ageImpact(shown: Graph, real: Real, nextMs: number, now: number, names: Names) {
  const follow = followers(real.before);
  const affected = new Set<string>(follow.map(({ id }) => id));
  const [before, seen] = [real.before, shown].map(asSeen(real, affected)) as [Graph, Graph];
  const [was, is] = [side(before, seen, real.ageMs), side(before, seen, nextMs)];
  return said(
    real,
    impactOf(was, is, distinct(follow.map(asTarget)), affected, now, names, { edited: null, said: null }),
  );
}

/** The shares that a change of the map brings, takes or changes at these places. */
export function sharesTouched(before: Graph, after: Graph, changed: readonly Target[]): ReadonlySet<string> {
  /** The ones that count at a place, each with its terms and whom it reaches. */
  const shares = (graph: Graph, on: Target, direct: boolean) =>
    new Map(
      (isOnMap(graph, on) ? (direct ? [on] : inheritanceChain(graph, on)) : [])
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
    const direct = !isOnMap(after, on) || (!isOnMap(before, on) && on.targetKind === "room");
    const [had, has] = [shares(before, on, direct), shares(after, on, direct)];
    for (const id of new Set([...had.keys(), ...has.keys()]))
      if (had.get(id) !== has.get(id)) affected.add(id);
  }
  return affected;
}
export const isOnMap = (graph: Graph, on: Target) =>
  on.targetKind === "room" ? graph.rooms.has(on.targetId) : graph.cards.has(on.targetId);

/** What a change of the map does to people at the places that it changes. `shown`: with the shares that count (`asSeen`). */
export function mapImpact(
  shown: readonly [Graph, Graph],
  real: Real,
  changed: readonly Target[],
  affected: ReadonlySet<string>,
  now: number,
  names: Names,
  skip: (grant: Grant) => boolean,
) {
  const [before, after] = [real.before, real.after ?? shown[1]].map(asSeen(real, affected)) as [Graph, Graph];
  return impactOf(
    side(before, shown[0], real.ageMs),
    side(after, shown[1], real.ageMs),
    changed,
    affected,
    now,
    names,
    { edited: null, said: null, unsaid: true, skip },
  );
}

/** Where a text about people looked, and at whom. `follows`: at each share that follows the time of a passkey. */
export type Looked =
  | { readonly on: readonly string[]; readonly who: readonly MemberId[]; readonly addresses: boolean }
  | { readonly follows: true };
/**
 * All that such a text read there, so that a request ends when it would say something else. Whoever has another share there
 * is not in it, and neither is any other place, or a share that the readers do not see (`sees`).
 */
export function lookedAt(
  graph: Graph,
  looked: Looked,
  ageMs: number,
  now: number,
  sees: Real["sees"],
): unknown {
  const review = reviewGraph(graph);
  const follow = "follows" in looked ? followers(graph) : [];
  const addresses = "follows" in looked || looked.addresses;
  const [on, who] =
    "follows" in looked ? [follow.map(targetKey), follow.map((wire) => wire.who)] : [looked.on, looked.who];
  const roots = [...review.rooms.keys()]
    .map((id): Target => roomTarget(id))
    .concat([...review.cards.keys()].map((id) => cardTarget(id)))
    .filter((target) => on.includes(targetKey(target)));
  const people = new Set<MemberId>([
    EVERYONE_MEMBER_ID,
    ...who.flatMap((id) => (review.members.has(id) ? [...leavesOf(review, id)] : [])),
  ]);
  // Each share once, with those of the people whom it reaches. Every place says only where it is, because all that
  // somebody has there follows from that.
  const shares: string[] = [];
  const read = new Set<string>();
  let timed = follow.length > 0;
  const places = impactTargets(review, roots, null).map((target) => {
    const chain = inheritanceChain(review, target);
    for (const wire of chain.flatMap((each) => review.wiresOn.get(targetKey(each)) ?? [])) {
      if (read.has(wire.id)) continue;
      read.add(wire.id);
      if (!isActive(wire, now)) continue;
      const mine = who.includes(wire.who);
      if (!mine && sees !== undefined && !sees(wire.id)) continue;
      const reached = [...leavesOf(review, wire.who)].filter((id) => people.has(id)).sort();
      const strangers = addresses && wire.who === KERNEL_SETS.signedIn.id;
      if (!mine && reached.length === 0 && !strangers) continue;
      const rows = combinedRequirements(graph, wire.id) ?? null;
      timed ||= wire.needsPasskey || rows?.some((row) => row.kind === "verification") === true;
      shares.push(canonicalJson([wire, rows, reached]));
    }
    const card = target.targetKind === "card" ? review.cards.get(target.targetId) : undefined;
    return canonicalJson([
      chain.map(targetKey),
      card && addresses
        ? [cardHostnames(card), workloadDriver(card), machinePlace(card), cardPort(card) ?? null]
        : null,
    ]);
  });
  return [places.sort(), shares.sort(), [...people].sort(), timed ? ageMs : null];
}

/** Without the maps of kitshn, such as in the demo: what the readers see is all there is. */
export const asShown = (before: Graph, after?: Graph): Real => ({
  before,
  after,
  ageMs: INITIAL_VERIFICATION_AGE_MS,
});
