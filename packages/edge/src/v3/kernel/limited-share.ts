// Why a call is refused although its caller holds a Wire for it: the ordinary rules leave out a Wire whose requirements
// only combined approvals can check. It explains a refusal that the rule already made and never decides one.
import { canUsePasskey, effectiveWires, isActive, leavesOf } from "@kitshn/core";
import {
  asTarget,
  coversScope,
  deployOperations,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  notAsked,
  normalizeWireRequirements,
  refusalSentence,
  type Graph,
  type MemberId,
  type Requirement,
  type WireId,
} from "@kitshn/core";
import { lastYesMakes } from "./operation-references.ts";
import { identitySnapshot } from "../db/identity-store.ts";
import { policyMap } from "../sharing/map.ts";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { identitySwitchedOn } from "./identity-on.ts";
import { isEnrollment, type Share } from "./share.ts";

/** The reason to add when only a share with a passkey covers `needs`, and the caller is no person. null: that is not it. */
export function passkeyShare(graph: Graph, caller: MemberId, needs: readonly Requirement[], now: number) {
  const leaf = graph.members.get(caller);
  if (leaf?.kind !== "leaf" || canUsePasskey(leaf.verifier) || caller === EVERYONE_MEMBER_ID) return null;
  const review = reviewGraph(graph);
  const covers = (need: Requirement) =>
    effectiveWires(review, asTarget(need)).filter(
      (wire) =>
        isActive(wire, now) &&
        leavesOf(review, wire.who).has(caller) &&
        coversScope({ level: wire.level, ops: wire.ops }, need.level, need.op),
    );
  const all = needs.map(covers);
  return all.length > 0 && all.every((wires) => wires.length > 0 && wires.every((wire) => wire.needsPasskey))
    ? refusalSentence({ reason: "share-asks-to-verify" })
    : null;
}

/** The limited Wires that cover all of `needs` for this caller, without those that the ordinary rule counts. Else null. */
function limitedWires(graph: Graph, caller: MemberId, needs: readonly Requirement[], now: number) {
  const review = reviewGraph(graph);
  if (needs.length === 0 || review === graph || caller === EVERYONE_MEMBER_ID) return null;
  const held = new Set<string>();
  for (const need of needs) {
    const grants = effectiveAudience(review, asTarget(need), now).grants.filter(
      (grant) => grant.leafId === caller && !graph.wires.has(grant.source.wireId),
    );
    if (!grants.some((grant) => coversScope(grant, need.level, need.op))) return null;
    for (const { source } of grants) held.add(source.wireId);
  }
  return held;
}
export const holdsLimited = (...of: Parameters<typeof limitedWires>) => limitedWires(...of) !== null;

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
  op: string,
  share?: Share,
): string | null {
  if (share) needs = needs.filter((need) => !isEnrollment(need));
  const review = reviewGraph(graph);
  const held = limitedWires(graph, caller, needs, now);
  if (held === null) return null;
  // A second approver changes nothing about it: without a page, one of the two can never say yes.
  const asksPage = (id: string) =>
    combinedRequirements(review, id)?.some((row) => row.kind === "page") === true;
  if ([...held].every(asksPage)) return refusalSentence({ reason: "no-page" });
  if (!identitySwitchedOn(sql)) return refusalSentence({ reason: "share-is-off" });
  if (share) return shareLimit(sql, caller, share, [...held] as WireId[], now);
  // A deploy asks by itself, so this share is not why it was refused.
  if (needs.every(({ op }) => deployOperations.some((each) => each === op))) return null;
  const refused = notAsked(op);
  if (refused) return refusalSentence({ reason: "limited-share", what: refused.what, why: refused.why });
  return refusalSentence({
    // The map asks for these by itself, except for a page that comes with files, a new Room with shares, and Undo that brings a share back.
    reason: lastYesMakes(op) ? "ask-in-map" : "ask-owner-to-change",
  });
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
