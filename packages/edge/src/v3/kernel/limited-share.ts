// Why a call is refused although its caller holds a Wire for it: the ordinary rules leave out a Wire whose requirements
// only combined approvals can check. It explains a refusal that the rule already made and never decides one.
import {
  asTarget,
  atLeast,
  coversScope,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  heldWireLimit,
  type Graph,
  type Grant,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import { reviewGraph } from "./graph.ts";
import { identitySwitchedOn } from "./identity-switch.ts";
import { supportsOperation } from "./operation-references.ts";

/** The caller's own Wires that the ordinary rules leave out on the target of `need`. It names nobody else's. */
function leftOut(graph: Graph, caller: MemberId, need: Requirement, now: number): Grant[] {
  const review = reviewGraph(graph);
  if (review === graph || caller === EVERYONE_MEMBER_ID) return [];
  return effectiveAudience(review, asTarget(need), now).grants.filter(
    (grant) => grant.leafId === caller && !graph.wires.has(grant.source.wireId),
  );
}

/** The reason to add to a refusal that misses `needs`, or null when no Wire of the caller would cover any of them. */
export function limitedShare(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  needs: readonly Requirement[],
  now: number,
): string | null {
  for (const need of needs) {
    const held = leftOut(graph, caller, need, now)
      .filter((grant) => coversScope(grant, need.level, need.op))
      // The Wire that allows the most changes describes the caller's access best.
      .sort((a, b) => Number(atLeast(b.level, "control")) - Number(atLeast(a.level, "control")))[0];
    if (held === undefined) continue;
    if (!identitySwitchedOn(sql))
      return "You hold a share here, but it gives no access while combined approvals are off.";
    if (need.op !== null && supportsOperation(need.op))
      return "You hold a share here, but this call cannot ask for its approvals. Reload the page, or run kitshn login and try again.";
    return heldWireLimit({ ...held, targetKind: held.source.on.targetKind });
  }
  return null;
}
