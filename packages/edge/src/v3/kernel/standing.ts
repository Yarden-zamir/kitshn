// An Action that runs by itself on the approvals of several people (`approval` of a recipe Action). They approve it once,
// and it runs while each of them, and the share that they rest on, is still there. It ends for good with a change of the
// Action, with a Pause, with End, and when one of them loses that share. Its request keeps all of this.
import { canonicalJson, type MemberId, type Requirement } from "@kitshn/core";
import { identityEnabled } from "../db/store.ts";
import { operationReference, type Projection } from "./operation-references.ts";

/** Why it does not run any more. `by`: who pressed End. */
export interface StandingEnd {
  readonly at: number;
  readonly why: "pause" | "share" | "end";
  readonly by?: MemberId;
}

const write = (sql: SqlStorage, id: string, path: string, value: unknown) =>
  void sql.exec(
    "UPDATE request_operation_refs SET projection=json_set(projection,?,json(?)) WHERE parent=?",
    path,
    JSON.stringify(value),
    id,
  );
const projectionOf = (sql: SqlStorage, id: string | undefined): Projection | null =>
  id === undefined || !identityEnabled(sql) ? null : operationReference(sql, id);

/** How this Action ended, or null while it runs. Missing: nobody knows its request any more. */
export function standingEnd(sql: SqlStorage, id: string, name: string): StandingEnd | null | undefined {
  const projection = projectionOf(sql, id);
  if (projection?.stands === undefined) return undefined;
  return projection.stands.find((each) => each.name === name)?.ended ?? projection.standsUntil ?? null;
}
export const approvalStands = (sql: SqlStorage, id: string | undefined, name: string) =>
  id !== undefined && standingEnd(sql, id, name) === null;

/** Whether its people approved all that a run needs now, such as the machine that it runs on. */
export function approvalCovers(sql: SqlStorage, id: string, name: string, needs: readonly Requirement[]) {
  const projection = projectionOf(sql, id);
  if (!projection || !approvalStands(sql, id, name)) return false;
  const approved = new Set(projection.review.spec.requirements.map((need) => canonicalJson(need)));
  return needs.every((need) => approved.has(canonicalJson(need)));
}

/** From now on this request keeps these Actions running, and no sweep deletes it. */
export const standsFor = (sql: SqlStorage, id: string, names: readonly string[]) =>
  write(
    sql,
    id,
    "$.stands",
    names.map((name) => ({ name })),
  );

/** The requests that Actions rest on, also those that ended: the card still says who approved it and why it ended. */
export const standingRequests = (sql: SqlStorage): readonly string[] =>
  identityEnabled(sql)
    ? sql
        .exec<{ id: string }>(
          "SELECT parent AS id FROM request_operation_refs WHERE json_type(projection,'$.stands')='array'",
        )
        .toArray()
        .map(({ id }) => id)
    : [];

/** One Action ends, and the others of its request go on. */
export function endStanding(sql: SqlStorage, id: string, name: string, end: StandingEnd): boolean {
  const projection = projectionOf(sql, id);
  if (!projection?.stands || !approvalStands(sql, id, name)) return false;
  write(
    sql,
    id,
    "$.stands",
    projection.stands.map((each) => (each.name === name ? { ...each, ended: end } : each)),
  );
  return true;
}

/** Who said yes to it, and when it began. */
export function standingBy(
  sql: SqlStorage,
  id: string,
): { readonly at: number; readonly by: readonly MemberId[] } | null {
  const [row] = sql
    .exec<{ at: number | null }>("SELECT closed_at AS at FROM request_parents WHERE id=?", id)
    .toArray();
  if (!row?.at) return null;
  const by = sql
    .exec<{ id: MemberId }>(
      `SELECT DISTINCT json_extract(a.decision,'$.leaf') AS id FROM request_answers a
        JOIN request_rows r ON r.parent=a.parent AND r.id=a.row_id
        WHERE a.parent=? AND json_extract(r.requirement,'$.kind')='approval' ORDER BY 1`,
      id,
    )
    .toArray()
    .map((each) => each.id);
  return { at: row.at, by };
}

/**
 * Ends what nobody stands by any more, for good: whoever takes access away expects nothing back because somebody undoes
 * another change. And it lets go of the requests that no Action names, so the sweep can take them. Whether one ended.
 */
export function endLostStanding(
  sql: SqlStorage,
  now: number,
  {
    holds,
    paused,
    named,
  }: {
    readonly holds: (id: string) => boolean;
    readonly paused: boolean;
    /** The requests that the Actions of the map name. */
    readonly named: () => ReadonlySet<string>;
  },
): boolean {
  if (!identityEnabled(sql)) return false;
  const all = sql
    .exec<{ id: string; over: number }>(
      `SELECT parent AS id, json_type(projection,'$.standsUntil') IS NOT NULL AS over FROM request_operation_refs
        WHERE json_type(projection,'$.stands')='array'`,
    )
    .toArray();
  if (all.length === 0) return false;
  const names = named();
  let ended = false;
  for (const { id, over } of all) {
    if (!names.has(id))
      sql.exec(
        "UPDATE request_operation_refs SET projection=json_remove(projection,'$.stands') WHERE parent=?",
        id,
      );
    else if (!over && (paused || !holds(id))) {
      write(sql, id, "$.standsUntil", { at: now, why: paused ? "pause" : "share" } satisfies StandingEnd);
      ended = true;
    }
  }
  return ended;
}
