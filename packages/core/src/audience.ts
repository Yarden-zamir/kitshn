// The one audience engine (pillar 2). The rule, the Access compiler, the daemon grant tables, the doors and K-105
// all read `effectiveAudience`, so they cannot disagree on who holds what.
import {
  asTarget,
  canUsePasskey,
  effectiveWires,
  getLeaf,
  isPublic,
  leavesOf,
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
  readonly asks: MemberId | null;
  readonly endsAt: number | null;
  readonly source: { readonly wireId: WireId; readonly who: MemberId; readonly on: Target };
}

export interface Audience {
  readonly target: Target;
  /** Anyone gets `view`. Compiles to a Cloudflare Access Bypass. */
  readonly publicView: boolean;
  readonly grants: readonly Grant[];
}

export const isActive = (wire: Pick<Wire, "endsAt">, now: number) =>
  wire.endsAt === null || now < wire.endsAt;

/** Every leaf grant on the target at `now`: expired Wires drop out, and so do non-person leaves of passkey Wires. */
export function effectiveAudience(graph: Graph, target: Target, now: number): Audience {
  const grants: Grant[] = [];
  for (const wire of effectiveWires(graph, target)) {
    if (!isActive(wire, now)) continue;
    for (const leafId of leavesOf(graph, wire.who)) {
      const leaf = getLeaf(graph, leafId);
      if (wire.needsPasskey && !canUsePasskey(leaf.verifier)) continue;
      grants.push({
        leafId,
        verifier: leaf.verifier,
        externalId: leaf.externalId,
        level: wire.level,
        ops: wire.ops,
        needsPasskey: wire.needsPasskey,
        asks: wire.asks,
        endsAt: wire.endsAt,
        source: {
          wireId: wire.id,
          who: wire.who,
          on: asTarget(wire),
        },
      });
    }
  }
  return { target, publicView: isPublic(graph, target), grants };
}
