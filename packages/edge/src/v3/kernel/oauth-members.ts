// A connected app is an ordinary Member. Only its connection proves who it is, so kitshn alone makes and ends it.
import type { Graph, MemberId } from "@kitshn/core";
import type { RowPatch } from "./changes.ts";

export const isOAuth = (member: { kind: string; verifier?: string } | null | undefined) =>
  member?.kind === "leaf" && member.verifier === "oauth";

export const oauthMember = (graph: Graph, id: string | null) =>
  id !== null && isOAuth(graph.members.get(id as MemberId));

export const oauthRefusal =
  "This Member is a connected app. It comes and goes with its connection, and belongs to no account.";

/**
 * What a change does to connected apps. Undo and compound operations write without `member.set`, so this reads the rows.
 * `connects`: the app whose connection this change makes.
 */
export function checkOAuthChanges(graph: Graph, patch: readonly RowPatch[], connects?: MemberId) {
  let ended = false;
  for (const row of patch) {
    if (row.table !== "members" || row.id === connects) continue;
    if (isOAuth(graph.members.get(row.id as MemberId))) return "invalid";
    ended ||= isOAuth(row.before?.member);
  }
  return ended ? "ended" : "unchanged";
}
