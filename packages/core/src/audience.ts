// The one audience engine (pillar 2). The rule, the Access compiler, the daemon grant tables, the doors and K-105
// all read `effectiveAudience`, so they cannot disagree on who holds what.
import {
  EVERYONE_MEMBER_ID,
  asTarget,
  atLeast,
  canUsePasskey,
  effectiveWires,
  getLeaf,
  isRestrictedVerifier,
  leavesOf,
  type Asks,
  type Graph,
  type Level,
  type MemberId,
  type Target,
  type Verifier,
  type Wire,
  type WireId,
} from "./model.ts";

/** One leaf's share of one active Wire. */
export interface Grant {
  readonly leafId: MemberId;
  readonly verifier: Verifier;
  readonly externalId: string;
  readonly level: Level;
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  readonly asks: Asks;
  readonly self?: false;
  readonly endsAt: number | null;
  readonly source: { readonly wireId: WireId; readonly who: MemberId; readonly on: Target };
}

export interface Audience {
  readonly target: Target;
  readonly grants: readonly Grant[];
}

export const isActive = (wire: Pick<Wire, "endsAt">, now: number) =>
  wire.endsAt === null || now < wire.endsAt;

/**
 * A `proxy_token` is checked separately. Only people receive a passkey Wire, even in a set, and a view, whose person
 * proves the passkey (`provesPasskey`).
 */
export const receivesWire = (wire: Pick<Wire, "needsPasskey">, verifier: Verifier) =>
  !isRestrictedVerifier(verifier) && (!wire.needsPasskey || canUsePasskey(verifier) || verifier === "view");

/**
 * Who holds something on the target at `now`. A view is left out, because its Wires give nobody anything
 * (`access/view`): no list of people, no page of a request and no machine has to know that views exist.
 */
export function effectiveAudience(graph: Graph, target: Target, now: number): Audience {
  const grants = grantsOn(graph, target, now);
  return { target, grants: grants.filter((grant) => grant.verifier !== "view") };
}

/**
 * Every ordinary leaf grant on the target, those of views too: expired Wires drop out, and so do non-person leaves of
 * passkey Wires. Only for a reader that then takes the grants of one caller (`callerLeaves`), who can be a view.
 */
export function grantsOn(graph: Graph, target: Target, now: number): readonly Grant[] {
  const grants: Grant[] = [];
  for (const wire of effectiveWires(graph, target)) {
    if (!isActive(wire, now)) continue;
    for (const leafId of leavesOf(graph, wire.who)) {
      const leaf = getLeaf(graph, leafId);
      if (!receivesWire(wire, leaf.verifier)) continue;
      grants.push({
        leafId,
        verifier: leaf.verifier,
        externalId: leaf.externalId,
        level: wire.level,
        ops: wire.ops,
        needsPasskey: wire.needsPasskey,
        asks: wire.asks,
        ...(wire.self === false ? { self: false as const } : {}),
        endsAt: wire.endsAt,
        source: {
          wireId: wire.id,
          who: wire.who,
          on: asTarget(wire),
        },
      });
    }
  }
  return grants;
}

/** A grant that leaves the `/op` middleware: the full level with no ask. */
export const isFullGrant = (grant: Grant) =>
  grant.ops === null && grant.asks === null && atLeast(grant.level, "view");

/**
 * A grant of full `control`: no `ops` list. A `control` grant narrowed by `ops` (such as `secrets.read.<KEY>`) runs only
 * those ops, so it never counts as control of the card or of the admin Room.
 */
export const hasFullControl = (grant: Pick<Grant, "level" | "ops">) =>
  grant.level === "control" && grant.ops === null;

/** Anyone, signed in or not, views the target: `everyone` holds a full-level grant. Compiles to an Access Bypass. */
export const everyoneViews = (audience: Audience) =>
  audience.grants.some((grant) => grant.leafId === EVERYONE_MEMBER_ID && isFullGrant(grant));

/** Between graph writes, the audience can change only at a Wire boundary. */
export function permissionChanges(graph: Graph, now: number, until: number): number[] {
  const changes = new Set<number>();
  for (const { endsAt } of graph.wires.values())
    if (endsAt !== null && now < endsAt && endsAt < until) changes.add(endsAt);
  return [...changes].sort((a, b) => a - b);
}
