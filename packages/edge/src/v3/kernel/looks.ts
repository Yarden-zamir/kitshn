// A look inside a Card (`card.look`): its approvals are used up, and for an hour they cover the reads that its page
// named, for the caller who asked. It is no share, so nobody can pass it on, and nothing brings it back. `until` in the
// projection of its request is the end: `holds` (operation-requests.ts) says no from then on, to a read as to a Session.
import { LOOK_MS, TERMINALS, type CardId, type OpenLook } from "@kitshn/core";
import { identityEnabled } from "../db/store.ts";
import type { Projection } from "./operation-references.ts";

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

export const lookOpens = (sql: SqlStorage, id: string, until: number, from?: string) =>
  void sql.exec(
    "UPDATE request_operation_refs SET projection=json_patch(projection,?) WHERE parent=?",
    JSON.stringify({ until, from }),
    id,
  );
/** Its time is over now. `endLooks` then closes what it opened. */
export const lookStops = (sql: SqlStorage, id: string, now: number) =>
  void sql.exec(
    "UPDATE request_operation_refs SET projection=json_set(projection,'$.until',min(json_extract(projection,'$.until'),?)) WHERE parent=?",
    now,
    id,
  );
/** For good: nothing gives a look its time again. */
export const lookEnds = (sql: SqlStorage, id: string, now: number) =>
  void sql.exec(
    `UPDATE request_operation_refs SET projection=json_set(projection,
      '$.until',min(json_extract(projection,'$.until'),?),'$.ended',json('true')) WHERE parent=?`,
    now,
    id,
  );
