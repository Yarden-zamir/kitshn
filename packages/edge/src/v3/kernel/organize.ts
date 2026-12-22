import {
  getCard,
  getLeaf,
  roomTarget,
  type Graph,
  type OrganizeEffects,
  type RoomId,
  type WireId,
} from "@kitshn/core";
import type { Writer } from "./changes.ts";
import { combinedRequirements } from "./graph.ts";

/** Only the HMAC sees these identity bindings. Replacing a sign-in under the same id invalidates consent. */
export function organizeBinding(graph: Graph, plan: OrganizeEffects) {
  const ids = new Set(plan.subjects.flatMap((subject) => subject.leaves));
  const identities = [...ids].sort().map((id) => {
    const { verifier, externalId } = getLeaf(graph, id);
    return { id, verifier, externalId };
  });
  // A Wire of the plan only describes combined requirements, so the exact ones go in beside it.
  const combined = plan.before.flatMap(({ id }) => {
    const requirements = combinedRequirements(graph, id);
    return requirements ? [{ id, requirements }] : [];
  });
  return { plan, identities, ...(combined.length ? { combined } : {}) };
}

/** Inside the kernel transaction. Reverse patch order restores each source before its cards and Wires. */
export function writeOrganization(graph: Graph, writer: Writer, plan: OrganizeEffects): RoomId {
  const roomId = crypto.randomUUID() as RoomId;
  writer.room(roomId, { id: roomId, name: plan.name, parentRoomId: plan.parentRoomId });
  for (const fields of plan.wires) {
    const id = crypto.randomUUID() as WireId;
    writer.wire(id, { ...fields, id, ...roomTarget(roomId) });
  }
  for (const { cardId } of plan.cards) writer.cardRow(cardId, { ...getCard(graph, cardId), roomId });
  for (const id of plan.remove) writer.wire(id, null);
  for (const id of plan.folders) writer.room(id, null);
  return roomId;
}
