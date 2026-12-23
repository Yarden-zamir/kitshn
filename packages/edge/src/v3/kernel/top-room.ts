// Who manages the whole map: `control` on the top Room. Apart from the rest of the state, so that asks.ts can read it.
import {
  KITSHN_ROOM_ID,
  callerLeaves,
  covers,
  effectiveAudience,
  roomTarget,
  type Graph,
  type MemberId,
  type Requirement,
  type Target,
} from "@kitshn/core";

/** The requirement of what only an owner does: `control` on the top Room, which every Room and card inherits. */
export const onTopRoom = (op: string): Requirement => ({
  ...roomTarget(KITSHN_ROOM_ID),
  level: "control",
  op,
});

/**
 * The grants that let the viewer do `op` on the whole map: `control` on the top Room for that op, with no Ask. The
 * check always names an op, never the full level, so a Wire with `ops: ["*"]` counts: such a Member manages the map
 * and opens no site. A check that belongs to a kernel route with no op names the op that gives the same thing, or a
 * name of its own in the shape of an op name. The passkey is the caller's to check (`topRoomRefusal`).
 */
export function topRoomGrants(graph: Graph, viewer: MemberId, op: string, now: number) {
  const need = onTopRoom(op);
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, roomTarget(KITSHN_ROOM_ID), now).grants.filter(
    (grant) => leaves.has(grant.leafId) && grant.asks === null && covers(grant, need, true),
  );
}

export const holdsTopRoom = (graph: Graph, viewer: MemberId, op: string, now: number): boolean =>
  topRoomGrants(graph, viewer, op, now).length > 0;

/** Whether a Wire gives the viewer or `everyone` something on the target. */
export function reachesTarget(graph: Graph, viewer: MemberId, target: Target, now: number): boolean {
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, target, now).grants.some((grant) => leaves.has(grant.leafId));
}

/** The op whose holder on the top Room reads the whole map: every Room, card, Wire and Member. */
export const READ_MAP = "state.read";
