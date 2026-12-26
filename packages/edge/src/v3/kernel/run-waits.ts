// Why a run waits that no machine took yet, for the check of its commit. Everybody who sees the commit reads it, so it
// names no machine.
import type { CardId, Graph } from "@kitshn/core";
import { KEEPALIVE_MS } from "@kitshn/core/client";
import { approvedOf, authorizedPlaces, type EventEngine, hadIt, type IsOnline } from "./pubsub.ts";

export type RunWait = "nobody" | "silent" | "busy";

/** `silent`: the first machine still has its turn, but its last ping is late. It loses the turn a moment later. */
export function runWait(
  sql: SqlStorage,
  graph: Graph,
  engine: EventEngine,
  run: string,
  now: number,
  isOnline: IsOnline,
  heardAt: (placeId: CardId) => number | null,
): RunWait | null {
  const row = engine.delivery(run)?.row;
  const sub = row && engine.subscription(row.subscription_id);
  if (row?.state !== "pending" || row.target !== "machine" || !sub) return null;
  const machines = authorizedPlaces(graph, sub.owner, sub.spec, now, approvedOf(sql, sub));
  if ("problem" in machines) return null;
  const had = hadIt(row);
  const there = machines.places.filter((place) => !had.has(place) && isOnline(place));
  if (there.length === 0) return "nobody";
  const heard = heardAt(there[0]!);
  if (heard !== null && now - heard > 1.5 * KEEPALIVE_MS) return "silent";
  const busy = new Set(
    sql
      .exec<{ place_id: string }>(
        "SELECT DISTINCT place_id FROM deliveries WHERE state = 'leased' AND target = 'machine'",
      )
      .toArray()
      .map((each) => each.place_id),
  );
  return there.every((place) => busy.has(place)) ? "busy" : null;
}
