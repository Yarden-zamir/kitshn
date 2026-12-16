import { atLeast, type Graph, type MemberId, type WireId } from "@kitshn/core";
import type { Wire } from "../db/store.ts";
import type { RowPatch } from "./changes.ts";

export const isOAuth = (member: { kind: string; verifier?: string } | null | undefined) =>
  member?.kind === "leaf" && member.verifier === "oauth";

export const oauthMember = (graph: Graph, id: string | null) =>
  id !== null && isOAuth(graph.members.get(id as MemberId));

export const oauthRefusal = "OAuth access can only be reduced or removed here.";

// Compare with this exact Wire, never the union of other grants or the editor's authority.
export function allowsWireEdit(graph: Graph, before: Wire | null | undefined, next: Omit<Wire, "id">) {
  if (oauthMember(graph, next.asks)) return false;
  if (!oauthMember(graph, next.who)) return !before || !oauthMember(graph, before.who);
  return (
    !!before &&
    before.who === next.who &&
    next.targetKind === "card" &&
    before.targetKind === next.targetKind &&
    before.targetId === next.targetId &&
    next.level !== "control" &&
    atLeast(before.level, next.level) &&
    (!before.needsPasskey || next.needsPasskey) &&
    (before.asks === null || before.asks === next.asks) &&
    next.endsAt !== null &&
    next.endsAt > 0 &&
    Number.isFinite(new Date(next.endsAt).getTime()) &&
    (before.endsAt === null || next.endsAt <= before.endsAt) &&
    next.ops !== null &&
    next.ops.length > 0 &&
    next.ops.every((op) => !op.includes("*") && !op.startsWith("secrets.") && before.ops?.includes(op))
  );
}

// Compound operations and old Undo patches can write without passing through member.set or wire.set.
export function checkOAuthChanges(graph: Graph, patch: readonly RowPatch[]) {
  let reduced = false;
  for (const row of patch) {
    if (row.table === "members") {
      const member = graph.members.get(row.id as MemberId);
      if (isOAuth(member)) return "invalid";
      if (isOAuth(row.before?.member)) {
        if (member) return "invalid";
        reduced = true;
      }
    }
    if (row.table === "wires") {
      const wire = graph.wires.get(row.id as WireId);
      if (wire && !allowsWireEdit(graph, row.before, wire)) return "invalid";
      if (row.before && oauthMember(graph, row.before.who)) reduced = true;
    }
  }
  return reduced ? "reduced" : "unchanged";
}
