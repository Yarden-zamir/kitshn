// Why a call is refused although its caller holds a Wire for it: the ordinary rules leave out a Wire whose requirements
// only combined approvals can check. It explains a refusal that the rule already made and never decides one.
import {
  asTarget,
  combinedOperations,
  coversScope,
  deployOperations,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  heldWireLimit,
  normalizeWireRequirements,
  refusalSentence,
  type Graph,
  type MemberId,
  type Requirement,
  type WireId,
} from "@kitshn/core";
import { keepsRequest } from "./operation-references.ts";
import { identitySnapshot } from "../db/identity-store.ts";
import { policyMap } from "../sharing/map.ts";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { identitySwitchedOn } from "./identity-switch.ts";
import { isEnrollment, type Share } from "./share.ts";

/** These reasons name nobody. */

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
  share?: Share,
): string | null {
  if (share) needs = needs.filter((need) => !isEnrollment(need));
  if (needs.length === 0) return null;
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
  if (!identitySwitchedOn(sql)) return refusalSentence({ reason: "share-is-off" });
  if (share) return shareLimit(sql, caller, share, [...held] as WireId[], now);
  // A deploy asks by itself, so this share is not why it was refused.
  if (needs.every(({ op }) => deployOperations.some((each) => each === op))) return null;
  if (needs.every(({ op }) => combinedOperations.some((each) => each === op)))
    return refusalSentence({
      // The map asks for these by itself, except for a page that comes with files, a new Room with shares, and Undo that brings a share back.
      reason: needs.some(({ op }) => keepsRequest(op ?? "")) ? "ask-owner-to-change" : "ask-in-map",
    });
  const limit = heldWireLimit(
    [...review.wires.values()]
      .filter(({ id }) => held.has(id))
      .map(({ asks, needsPasskey, ...scope }) => ({
        ...scope,
        requirements:
          combinedRequirements(graph, scope.id) ?? normalizeWireRequirements({ asks, needsPasskey }),
      })),
  );
  return refusalSentence({ reason: "limited-share", limit });
}

/**
 * What the holder of a limited Wire can do instead of a refused `wire.share`. An owner with an ordinary Wire always
 * exists (K-105). The map can ask for the approvals of a Wire for somebody who is already there, but only when the
 * caller sees each approver that the new Wire must keep.
 */
function shareLimit(
  sql: SqlStorage,
  caller: MemberId,
  share: Share,
  held: readonly WireId[],
  now: number,
): string {
  const map = policyMap(identitySnapshot(sql), caller, now);
  const visible = new Set(map.visible.members.map((member) => member.id));
  const inMap =
    map.canReview(asTarget(share), "wire.set") &&
    map.sources.some(
      (wire) =>
        held.includes(wire.id) &&
        normalizeWireRequirements(wire).every((row) => row.kind !== "approval" || visible.has(row.memberId)),
    );
  if (share.who.some((who) => "create" in who)) return refusalSentence({ reason: "ask-owner-to-add", inMap });
  return refusalSentence({ reason: inMap ? "ask-in-map" : "ask-owner-to-share" });
}
