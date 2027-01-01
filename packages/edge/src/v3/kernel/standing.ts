// An Action or a subscription that runs by itself on the approvals of several people (`approval`). They approve it once,
// and it runs while each of them, and the share that they rest on, is still there. It ends for good with a change of the
// Action, with a Pause, with End, and when one of them loses that share. Its request keeps all of this.
import type { Giver } from "./gives.ts";
import { STANDING } from "../db/identity-migration.ts";
import type { Part } from "../requests/authority.ts";
import { canonicalJson, scheduleWords, type Graph, type MemberId, type Requirement } from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import type { RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { APPROVED_MOVES, APPROVED_PAGES, OLD_MACHINE_STAYS, RELEASE_REQUEST } from "../db/schema.ts";
import { changeReference, operationReference, readOnce, type Projection } from "./operation-references.ts";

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
  readonly why: "pause" | "off" | "share" | "end" | "copy";
  readonly by?: MemberId;
}

const write = (sql: SqlStorage, id: string, path: string, value: unknown) =>
  changeReference(sql, id, "json_set(projection,?,json(?))", path, JSON.stringify(value));
const projectionOf = (sql: SqlStorage, id: string | undefined): Projection | null =>
  id === undefined ? null : operationReference(sql, id);

/** How this Action ended, or null while it runs. Missing: nobody knows its request any more. */
export const standingEnd = (sql: SqlStorage, id: string, name: string) => endIn(projectionOf(sql, id), name);
function endIn(projection: Projection | null, name: string): StandingEnd | null | undefined {
  if (projection?.stands === undefined) return undefined;
  return projection.stands.find((each) => each.name === name)?.ended ?? projection.standsUntil ?? null;
}
export const approvalStands = (sql: SqlStorage, id: string | undefined, name: string) =>
  id !== undefined && standingEnd(sql, id, name) === null;

/** The needs that the people of a request approved for this one of it, and whether they still stand by it. Two rows. */
export function approvedFor(sql: SqlStorage, id: string, name: string): Approved {
  const projection = projectionOf(sql, id);
  const own = projection?.stands?.find((each) => each.name === name);
  const asked = new Set((projection?.review.spec.requirements ?? []).map((need) => canonicalJson(need)));
  return {
    needs: new Set(own?.needs?.filter((need) => asked.has(own.askedAs?.[need] ?? need))),
    stands: endIn(projection, name) === null,
  };
}
export interface Approved {
  readonly needs: ReadonlySet<string>;
  readonly stands: boolean;
}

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
  const approved = approvedFor(sql, id, name);
  return approved.stands && needs.every((need) => holdsNeed(graph, caller, need, approved.needs, now));
}
export const holdsNeed = (
  graph: Graph,
  caller: MemberId,
  need: Requirement,
  approved: ReadonlySet<string>,
  now: number,
): boolean =>
  approved.has(canonicalJson(need)) ||
  // It runs with nobody at a page, so a yes to this change is none for the share of the caller (as in `checkActions`).
  evaluateRule(graph, { caller, passkey: false, page: undefined, requirements: [need] }, now).verdict ===
    "run";
/** Whether their share asks the person at the page for this. Nobody is there later, so it would never hold. */
export const asksAtPage = (graph: Graph, caller: MemberId, need: Requirement, now: number): boolean => {
  const rule = evaluateRule(graph, { caller, passkey: false, page: undefined, requirements: [need] }, now);
  return rule.verdict === "refuse" && rule.reason === "missing" && rule.missing[0]?.atPage !== undefined;
};

/** From now on this request keeps these Actions running, and no sweep deletes it. */
export const standsFor = (sql: SqlStorage, id: string, all: readonly StandingNeeds[]) =>
  write(sql, id, "$.stands", all.map(stored));
const stored = ({ name, needs, askedAs }: StandingNeeds) => ({
  name,
  needs: needs.map((need) => canonicalJson(need)),
  ...(askedAs && {
    askedAs: Object.fromEntries(needs.map((need) => [canonicalJson(need), canonicalJson(askedAs(need))])),
  }),
});
/** What runs by itself, and what each of its runs needs. */
export interface StandingNeeds {
  readonly name: string;
  readonly needs: readonly Requirement[];
  /** How the request named a need. A card that an Undo brings back was gone then, so it named the Room. */
  readonly askedAs?: (need: Requirement) => Requirement;
}

/** More of them. They end with the request, also when that is over already. */
export function standsAlso(sql: SqlStorage, id: string, all: readonly StandingNeeds[]): void {
  if (all.length === 0) return;
  const stands = projectionOf(sql, id)?.stands ?? [];
  const news = all.filter(({ name }) => !stands.some((each) => each.name === name));
  if (news.length > 0) write(sql, id, "$.stands", [...stands, ...news.map(stored)]);
}
/** All that the people of a request approved, for whatever it is about. */
export const requestNeeds = (sql: SqlStorage, id: string): ReadonlySet<string> =>
  new Set((projectionOf(sql, id)?.review.spec.requirements ?? []).map((need) => canonicalJson(need)));
/** Whether somebody ended this one on purpose. A Pause or a lost share says nothing about what comes next. */
export const endedByHand = (sql: SqlStorage, id: string, name: string) =>
  standingEnd(sql, id, name)?.why === "end";

/** How many events waited when it ended. The card says it. */
export function countDropped(sql: SqlStorage, id: string, name: string, dropped: number): void {
  const stands = projectionOf(sql, id)?.stands;
  if (stands)
    write(
      sql,
      id,
      "$.stands",
      stands.map((each) => (each.name === name ? { ...each, dropped: (each.dropped ?? 0) + dropped } : each)),
    );
}

/** The requests that Actions rest on, also those that ended: the card still says who approved it and why it ended. */
export const standingRequests = (sql: SqlStorage): readonly string[] =>
  sql
    .exec<{ id: string }>(`SELECT parent AS id FROM request_operation_refs WHERE ${STANDING}`)
    .toArray()
    .map(({ id }) => id);

/**
 * The requests that something still reads whole, so they outlive the others: those of Actions, and the one that approved
 * the live version of a page. The page of the next version says who can open it since then.
 */
export const keptRequests = (sql: SqlStorage): readonly string[] => [
  ...standingRequests(sql),
  ...sql
    .exec<{ id: string }>(
      `SELECT ${RELEASE_REQUEST} AS id FROM site_releases WHERE ${APPROVED_PAGES}
             UNION ALL SELECT ${RELEASE_REQUEST} FROM site_releases WHERE ${APPROVED_MOVES}
               AND ${OLD_MACHINE_STAYS}`,
    )
    .toArray()
    .map(({ id }) => id),
];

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

/** When the last of them approved it. 0: nobody knows. */
export const closedAt = (sql: SqlStorage, id: string): number =>
  sql.exec<{ at: number | null }>("SELECT closed_at AS at FROM request_parents WHERE id=?", id).toArray()[0]
    ?.at ?? 0;
/** Who said yes to it. */
export const approversOf = (sql: SqlStorage, id: string): readonly MemberId[] =>
  sql
    .exec<{ id: MemberId }>(
      `SELECT DISTINCT json_extract(a.decision,'$.leaf') AS id FROM request_answers a
        JOIN request_rows r ON r.parent=a.parent AND r.id=a.row_id
        WHERE a.parent=? AND json_extract(r.requirement,'$.kind')='approval' ORDER BY 1`,
      id,
    )
    .toArray()
    .map((each) => each.id);
/** Whoever approved it, as `Giver`. `caller`: they verified for it. */
export function giversOf(sql: SqlStorage, id: string, { memberId, passkey }: Giver): readonly Giver[] {
  const verified = sql
    .exec(
      `SELECT 1 FROM request_answers a JOIN request_rows r ON r.parent=a.parent AND r.id=a.row_id
        WHERE a.parent=? AND json_extract(r.requirement,'$.kind')='verification' LIMIT 1`,
      id,
    )
    .toArray();
  const proved = new Set(
    sql
      .exec<{ id: string }>(
        `SELECT json_extract(a.decision,'$.leaf') AS id FROM request_answers a
          JOIN request_rows r ON r.parent=a.parent AND r.id=a.row_id
          WHERE a.parent=? AND json_extract(r.requirement,'$.kind')='approval'
            AND json_extract(a.decision,'$.evidenceRef') IS NOT NULL`,
        id,
      )
      .toArray()
      .map((each) => each.id),
  );
  return [
    { memberId, passkey: passkey || verified.length > 0 },
    // Their share for the operation can need no passkey, and the one for what it gives can. So the proof of their yes counts.
    ...approversOf(sql, id).map((who) => ({ memberId: who, passkey: proved.has(who) })),
  ];
}
/** The same, and when it began. */
export function standingBy(
  sql: SqlStorage,
  id: string,
): { readonly at: number; readonly by: readonly MemberId[] } | null {
  const at = closedAt(sql, id);
  return at === 0 ? null : { at, by: approversOf(sql, id) };
}

/** Whether this person approved the request. It reads the answers only, for a list that asks about many requests. */
export const approvedBy = (sql: SqlStorage, id: string, member: MemberId): boolean =>
  sql
    .exec(
      `SELECT 1 FROM request_answers a JOIN request_rows r ON r.parent=a.parent AND r.id=a.row_id
        WHERE a.parent=? AND json_extract(a.decision,'$.leaf')=? AND json_extract(r.requirement,'$.kind')='approval'`,
      id,
      member,
    )
    .toArray().length > 0;

/** What runs by itself and names a request. `covers`: whether it still has all that it needs, also its owner's own part. */
export interface Named {
  readonly name: string;
  readonly covers: () => boolean;
}

export interface ApprovalView {
  readonly request: string;
  readonly at: number;
  readonly by: readonly MemberId[];
  /** How many approved it, also those whom the reader does not see. */
  readonly people: number;
  readonly ended: StandingEnd | null;
  /** The events that waited when it ended. */
  readonly dropped?: number;
}
/** Who approved it, and whether it still runs. */
export function approvalView(sql: SqlStorage, request: string, name: string): ApprovalView {
  const projection = projectionOf(sql, request);
  const ended = endIn(projection, name);
  const by = ended === undefined ? null : standingBy(sql, request);
  if (by === null) return { request, at: 0, by: [], people: 0, ended: { at: 0, why: "copy" } };
  const dropped = projection?.stands?.find((each) => each.name === name)?.dropped;
  return { request, ...by, people: by.by.length, ended: ended ?? null, ...(dropped ? { dropped } : {}) };
}
/** It needs approvals and never had any: whoever set it up does not hold alone what its runs need. */
export const NEVER_APPROVED: ApprovalView = {
  request: "",
  at: 0,
  by: [],
  people: 0,
  ended: { at: 0, why: "share" },
};
/** The same for somebody who sees only these Members. */
export function approvalSeen(view: ApprovalView, seen: ReadonlySet<string>): ApprovalView {
  const { ended } = view;
  const by = ended?.by !== undefined && !seen.has(ended.by) ? { at: ended.at, why: ended.why } : ended;
  return { ...view, by: view.by.filter((id) => seen.has(id)), ended: by };
}

/** Only the first look writes. From then on each of them rests on its own shares. */
function noteParts(sql: SqlStorage, id: string, found: Parameters<typeof newParts>[0]): void {
  const news = newParts(found);
  const stands = news.size === 0 ? undefined : projectionOf(sql, id)?.stands;
  if (stands)
    write(
      sql,
      id,
      "$.stands",
      stands.map((each) => (news.has(each.name) ? { ...each, part: news.get(each.name) } : each)),
    );
}
const newParts = (
  found: readonly {
    readonly each: { readonly name: string; readonly part?: Part };
    readonly part: Part | null;
  }[],
) =>
  new Map(
    found.flatMap(({ each, part }) => (part !== null && !each.part ? [[each.name, part] as const] : [])),
  );

/**
 * Ends what nobody stands by any more, for good: whoever takes access away expects nothing back because somebody undoes
 * another change. And it lets go of the requests that no Action names, so the sweep can take them. Whether one ended.
 * An error ends nothing. The next change of the map asks again, and each run asks for itself.
 */
export function endLostStanding(
  sql: SqlStorage,
  now: number,
  {
    parts,
    paused,
    named,
  }: {
    /** What runs on a request, each with what it rests on now. null: combined approvals are off, so nothing runs. */
    readonly parts: (id: string) =>
      | readonly {
          readonly each: { readonly name: string; readonly part?: Part };
          readonly part: Part | null;
        }[]
      | null;
    readonly paused: boolean;
    /** The Actions of the map and the subscriptions, by the request that they name. */
    readonly named: () => ReadonlyMap<string, readonly Named[]>;
  },
): boolean {
  const all = sql
    .exec<{ id: string; over: number }>(
      `SELECT parent AS id, json_type(projection,'$.standsUntil') IS NOT NULL AS over FROM request_operation_refs
        WHERE ${STANDING}`,
    )
    .toArray();
  if (all.length === 0) return false;
  const users = named();
  let ended = false;
  for (const { id, over } of all) {
    const own = users.get(id);
    if (!own) changeReference(sql, id, "json_remove(projection,'$.stands')");
    else if (!over)
      try {
        const current = paused ? null : parts(id);
        if (current === null) {
          write(sql, id, "$.standsUntil", { at: now, why: paused ? "pause" : "share" } satisfies StandingEnd);
          ended = true;
          continue;
        }
        noteParts(sql, id, current);
        const lost = new Set(current.flatMap(({ each, part }) => (part === null ? [each.name] : [])));
        readOnce(sql, () => {
          for (const each of own) if (!lost.has(each.name) && !each.covers()) lost.add(each.name);
        });
        for (const name of lost) if (endStanding(sql, id, name, { at: now, why: "share" })) ended = true;
      } catch (error) {
        console.error("v3 approvals of an Action not checked", error);
      }
  }
  return ended;
}
