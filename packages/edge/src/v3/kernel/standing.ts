// An Action that runs by itself on the approvals of several people (`approval` of a recipe Action). They approve it once,
// and it runs while each of them, and the share that they rest on, is still there. It ends for good with a change of the
// Action, with a Pause, with End, and when one of them loses that share. Its request keeps all of this.
import {
  canonicalJson,
  evaluateRule,
  scheduleWords,
  type CardId,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import type { RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { identityEnabled } from "../db/store.ts";
import { operationReference, type Projection } from "./operation-references.ts";

/** Whether something else than a person at a button starts it. Only such an Action rests on approvals. */
export const runsAlone = ({ schedule, trigger }: RecipeAction) =>
  schedule !== undefined || trigger !== undefined;

const TRIGGERS = {
  login: "each time kitshn starts on the machine",
  wake: "each time the machine connects again",
  webhook: "each time somebody calls its address",
};
/** When it runs, in the words of a page. */
export const whenOf = ({ schedule, trigger }: RecipeAction) =>
  [
    ...(schedule === undefined ? [] : [scheduleWords(schedule)]),
    ...(trigger === undefined ? [] : [TRIGGERS[trigger]]),
  ].join(", and ");

/** Why it does not run any more. `by`: who pressed End. */
export interface StandingEnd {
  readonly at: number;
  /** `copy`: kitshn came back from a copy, which holds no requests. */
  readonly why: "pause" | "share" | "end" | "copy";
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

/**
 * Whether a run has all that it needs now, such as the machine that it runs on: what whoever set it up holds alone, and
 * the rest from the people who approved it.
 */
export function approvalCovers(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  id: string,
  name: string,
  needs: readonly Requirement[],
  now: number,
) {
  const projection = projectionOf(sql, id);
  if (!projection || !approvalStands(sql, id, name)) return false;
  const approved = new Set(projection.review.spec.requirements.map((need) => canonicalJson(need)));
  return needs.every(
    (need) =>
      approved.has(canonicalJson(need)) ||
      evaluateRule(graph, { caller, passkey: false, requirements: [need] }, now).verdict === "run",
  );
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

/** An Action of the map that names a request. */
export interface ApprovedAction {
  readonly cardId: CardId;
  readonly name: string;
  readonly action: RecipeAction;
}

/**
 * Ends what nobody stands by any more, for good: whoever takes access away expects nothing back because somebody undoes
 * another change. And it lets go of the requests that no Action names, so the sweep can take them. Whether one ended.
 * An error ends nothing. The next change of the map asks again, and each run asks for itself.
 */
export function endLostStanding(
  sql: SqlStorage,
  now: number,
  {
    holds,
    covers,
    paused,
    named,
  }: {
    readonly holds: (id: string) => boolean;
    /** Whether this one still has all that it needs, also what its owner holds alone. */
    readonly covers: (each: ApprovedAction) => boolean;
    readonly paused: boolean;
    /** The Actions of the map, by the request that they name. */
    readonly named: () => ReadonlyMap<string, readonly ApprovedAction[]>;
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
  const actions = named();
  let ended = false;
  for (const { id, over } of all) {
    const own = actions.get(id);
    if (!own)
      sql.exec(
        "UPDATE request_operation_refs SET projection=json_remove(projection,'$.stands') WHERE parent=?",
        id,
      );
    else if (!over)
      try {
        if (paused || !holds(id)) {
          write(sql, id, "$.standsUntil", { at: now, why: paused ? "pause" : "share" } satisfies StandingEnd);
          ended = true;
        } else
          for (const each of own)
            if (!covers(each) && endStanding(sql, id, each.name, { at: now, why: "share" })) ended = true;
      } catch (error) {
        console.error("v3 approvals of an Action not checked", error);
      }
  }
  return ended;
}
