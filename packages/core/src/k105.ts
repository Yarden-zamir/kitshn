// K-105: the lockout guard. The kernel runs it after every Wire and Member edit and rejects an edit that fails it.
// Only K-105 and Pause override the owner (pillar 3).
import { effectiveAudience } from "./audience.ts";
import { adminCard, cardTarget, type Graph, type MemberId } from "./model.ts";

export type K105Result =
  | { readonly ok: true; readonly owners: readonly MemberId[] }
  | { readonly ok: false; readonly reason: "no-admin-card" | "no-permanent-owner" };

/**
 * `admin` stays reachable at `control` by at least one person. Timed, `ops`-scoped and `asks` Wires do not count,
 * because each of them can leave the owner locked out.
 */
export function checkK105(graph: Graph, now: number): K105Result {
  const admin = adminCard(graph);
  if (!admin) return { ok: false, reason: "no-admin-card" };
  const owners = new Set<MemberId>();
  for (const grant of effectiveAudience(graph, cardTarget(admin.id), now).grants)
    if (
      grant.verifier === "person" &&
      grant.level === "control" &&
      grant.ops === null &&
      grant.asks === null &&
      grant.endsAt === null
    )
      owners.add(grant.leafId);
  if (owners.size === 0) return { ok: false, reason: "no-permanent-owner" };
  return { ok: true, owners: [...owners].sort() };
}
