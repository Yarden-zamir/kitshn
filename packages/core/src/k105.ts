// K-105: the lockout guard. The kernel runs it after every Wire and Member edit and rejects an edit that fails it.
// Only K-105 and Pause override the owner (pillar 2).
import { effectiveAudience, hasFullControl } from "./audience.ts";
import { mayHoldDuty } from "./guest.ts";
import {
  KITSHN_ROOM_ID,
  callerLeaves,
  getLeaf,
  roomTarget,
  type Graph,
  type MemberId,
  type WireId,
} from "./model.ts";

export type K105Result =
  | { readonly ok: true; readonly owners: readonly MemberId[] }
  | { readonly ok: false; readonly reason: "no-top-room" | "no-permanent-owner" };

/**
 * The top Room stays reachable at `control` by at least one person. Timed, `ops`-scoped and `asks` Wires do not
 * count, because each of them can leave the owner locked out. Neither does a guest, who leaves with their last share.
 */
export function checkK105(
  graph: Graph,
  now: number,
  viable: (owner: MemberId, wire: WireId) => boolean = () => true,
): K105Result {
  if (!graph.rooms.has(KITSHN_ROOM_ID)) return { ok: false, reason: "no-top-room" };
  const owners = new Set<MemberId>();
  for (const grant of effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now).grants)
    if (
      grant.verifier === "person" &&
      mayHoldDuty(getLeaf(graph, grant.leafId)) &&
      hasFullControl(grant) &&
      grant.asks === null &&
      grant.endsAt === null &&
      viable(grant.leafId, grant.source.wireId)
    )
      owners.add(grant.leafId);
  if (owners.size === 0) return { ok: false, reason: "no-permanent-owner" };
  return { ok: true, owners: [...owners].sort() };
}

/**
 * Whether somebody is an owner: full control of kitshn, also where their share asks for a passkey or an approval first. It
 * says who they are, so a page can speak to them, and it gives nothing: the rule of each call says what they may do now.
 */
export function isOwner(graph: Graph, viewer: MemberId, now: number): boolean {
  if (!graph.rooms.has(KITSHN_ROOM_ID)) return false;
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now).grants.some(
    (grant) => leaves.has(grant.leafId) && hasFullControl(grant),
  );
}
