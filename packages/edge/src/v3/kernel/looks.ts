// A look inside a Card (`card.look`): its approvals are used up, and for an hour they cover the reads that its page
// named, for the caller who asked. It is no share, so nobody can pass it on, and nothing brings it back. `until` in the
// projection of its request is the end: `holds` (operation-requests.ts) says no from then on, to a read as to a Session.
import { LOOK_MS, TERMINALS, type CardId, type Graph, type OpenLook } from "@kitshn/core";
import { identityEnabled, renewPolicyEpoch } from "../db/store.ts";
import { reviewGraph } from "./graph.ts";
import { changeReference, type Projection } from "./operation-references.ts";

/**
 * How long something counts that a share or an approval gives: `ms`, or less. It never lasts longer than a share that it
 * rests on. Each of these ends by its time, so the first end at which it no longer holds is its own end.
 */
export function endOf(graph: Graph, now: number, ms: number, holds: (at: number) => boolean): number {
  const ends = [...reviewGraph(graph).wires.values()].flatMap(({ endsAt }) =>
    endsAt !== null && endsAt > now && endsAt < now + ms ? [endsAt] : [],
  );
  return [...new Set(ends)].sort((a, b) => a - b).find((end) => !holds(end)) ?? now + ms;
}

/** The looks that kitshn did not end yet, also one whose time ran out just now: its Sessions still have to close. */
export function looksToEnd(sql: SqlStorage, now: number): readonly OpenLook[] {
  // Whether the database has these tables. They stay when somebody switches combined approvals off.
  if (!identityEnabled(sql)) return [];
  return sql
    .exec<{ id: string; op: string; projection: string }>(
      `SELECT p.id, json_extract(p.frozen,'$.op') AS op, r.projection FROM request_parents p JOIN request_operation_refs r ON r.parent=p.id
        WHERE p.closed_at>? AND p.closed='consumed' AND json_extract(p.frozen,'$.op') IN (SELECT value FROM json_each(?))
        ORDER BY p.closed_at DESC, p.id`,
      now - 2 * LOOK_MS,
      JSON.stringify(["card.look", ...TERMINALS]),
    )
    .toArray()
    .flatMap(({ id, op, projection }) => {
      const { until, ended, identity, review, from } = JSON.parse(projection) as Projection;
      const { requirements } = review.spec;
      if (until === undefined || ended) return [];
      return [
        {
          id,
          caller: identity.memberId,
          cardId: requirements[0]!.targetId as CardId,
          ops: requirements.flatMap(({ op }) => op ?? []),
          ...(op === "card.look" ? {} : { terminal: op }),
          ...(from === undefined ? {} : { from }),
          until,
        },
      ];
    });
}
export const openLooks = (sql: SqlStorage, now: number) =>
  looksToEnd(sql, now).filter(({ until }) => until > now);

/** Also a door for an IP address, a terminal and an approved port. The machines hear of it with their next renewal. */
const change = (...args: Parameters<typeof changeReference>) => {
  changeReference(...args);
  renewPolicyEpoch(args[0]);
};
export const lookOpens = (sql: SqlStorage, id: string, until: number, from?: string) =>
  change(sql, id, "json_patch(projection,?)", JSON.stringify({ until, from }));
const EARLIER = "'$.until',min(json_extract(projection,'$.until'),?)";
/** Its time is over now. `endLooks` then closes what it opened. */
export const lookStops = (sql: SqlStorage, id: string, now: number) =>
  change(sql, id, `json_set(projection,${EARLIER})`, now);
/** For good: nothing gives a look its time again. */
export const lookEnds = (sql: SqlStorage, id: string, now: number) =>
  change(sql, id, `json_set(projection,${EARLIER},'$.ended',json('true'))`, now);
