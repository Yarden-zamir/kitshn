// Why a call is refused although its caller holds a Wire for it: the ordinary rules leave out a Wire whose requirements
// only combined approvals can check. It explains a refusal that the rule already made and never decides one.
import {
  asTarget,
  combinedOperations,
  coversScope,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  heldWireLimit,
  normalizeWireRequirements,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { identitySwitchedOn } from "./identity-switch.ts";

/**
 * The reason to add to a refusal that misses `needs`, or null when the caller's own limited Wires would not cover all of
 * them. It names the Wires of nobody else.
 */
export function limitedShare(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  needs: readonly Requirement[],
  now: number,
): string | null {
  const review = reviewGraph(graph);
  if (review === graph || caller === EVERYONE_MEMBER_ID) return null;
  const held = new Set<string>();
  for (const need of needs) {
    const grants = effectiveAudience(review, asTarget(need), now).grants.filter(
      (grant) => grant.leafId === caller && !graph.wires.has(grant.source.wireId),
    );
    if (!grants.some((grant) => coversScope(grant, need.level, need.op))) return null;
    for (const { source } of grants) held.add(source.wireId);
  }
  if (!identitySwitchedOn(sql))
    return "You hold a share here, but it gives no access while combined approvals are off.";
  if (needs.every((need) => combinedOperations.some((op) => op === need.op)))
    return "You hold a share here, but this call cannot ask for its approvals. Make this change in the map.";
  return heldWireLimit(
    [...review.wires.values()]
      .filter(({ id }) => held.has(id))
      .map(({ asks, needsPasskey, ...scope }) => ({
        ...scope,
        requirements:
          combinedRequirements(graph, scope.id) ?? normalizeWireRequirements({ asks, needsPasskey }),
      })),
  );
}
