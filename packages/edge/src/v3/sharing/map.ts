import {
  buildGraph,
  callerLeaves,
  inheritanceChain,
  isActive,
  leavesOf,
  opPatternCovers,
  targetKey,
  type Target,
  INITIAL_VERIFICATION_AGE_MS,
  externalProjection,
  normalizeWireRequirements,
  type MemberId,
  type Wire,
} from "@kitshn/core";
import { identitySnapshot, toPolicyWire } from "../db/identity-store.ts";
import { graphEntities } from "../kernel/graph.ts";
import { holdsTopRoom, READ_MAP, visibleGraph } from "../kernel/state.ts";

// Passive reads carry no action proof. Conditional Wires describe reach but cannot
// confer whole-map access, control of a target, key visibility or route diagnostics.
export function policyMap(snapshot: ReturnType<typeof identitySnapshot>, member: MemberId, now: number) {
  const entities = graphEntities(snapshot);
  const sources = snapshot.wires.map(toPolicyWire);
  const projection = externalProjection({ ...entities, wires: sources }, snapshot.trust.defaultAgeMs);
  const wires = sources.map((wire): Wire => {
    if (!("requirements" in wire)) return wire;
    const rows = normalizeWireRequirements(wire);
    const { requirements: _, ...scope } = wire;
    return {
      ...scope,
      asks: rows.find((r) => r.kind === "approval")?.memberId ?? null,
      needsPasskey: rows.some((r) => r.kind === "verification"),
    };
  });
  const authority = buildGraph({ ...entities, wires: wires.filter((w) => projection.unconditional(w.id)) });
  const display = buildGraph({ ...entities, wires });
  const admin = holdsTopRoom(authority, member, READ_MAP, now);
  const visible = admin ? { ...entities, wires } : visibleGraph(display, member, now, authority);
  const ids = new Set(visible.wires.map((w) => w.id));
  // Offer review only. The request evaluates every condition and delegation.
  const leaves = [...callerLeaves(display, member)];
  const reviewTargets = { "wire.set": new Set<string>(), "wire.delete": new Set<string>() };
  for (const w of visible.wires) {
    if (w.level !== "control" || !isActive(w, now) || !leaves.some((id) => leavesOf(display, w.who).has(id)))
      continue;
    for (const [op, targets] of Object.entries(reviewTargets))
      if (w.ops === null || w.ops.some((pattern) => opPatternCovers(pattern, op))) targets.add(targetKey(w));
  }
  const canReview = (target: Target, op: keyof typeof reviewTargets) =>
    inheritanceChain(display, target).some((on) => reviewTargets[op].has(targetKey(on)));
  // member.set still uses the legacy graph reader. Do not offer enrollment
  // when any extended Wire or a changed inherited window would block it.
  const canEnroll =
    snapshot.trust.defaultAgeMs === INITIAL_VERIFICATION_AGE_MS &&
    !sources.some((wire) => "requirements" in wire) &&
    holdsTopRoom(authority, member, "member.set", now);
  const details = new Map(
    sources
      .filter((w) => ids.has(w.id) && "requirements" in w)
      .map((w) => [
        w.id,
        { requirements: normalizeWireRequirements(w), defaultAgeMs: snapshot.trust.defaultAgeMs },
      ]),
  );
  const conditions = (id: Wire["id"]) => details.get(id) ?? {};
  return {
    canReview,
    canEdit: Object.values(reviewTargets).some((targets) => targets.size > 0),
    canEnroll,
    authority,
    conditions,
    projection,
    display,
    admin,
    visible,
    sources: sources.filter((w) => ids.has(w.id)),
  };
}
export type PolicyMap = ReturnType<typeof policyMap>;
