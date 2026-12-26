// Which requests of several people History has to look at for a reader, newest first, without reading the others. The page
// of each one still decides whether the reader sees it, because who may answer can change.
import { callerLeaves, leavesOf, type Graph, type MemberId } from "@kitshn/core";
import { digest } from "../identity/session.ts";

/** The name of the people that a request is for: who asks, and the Members that its shares name, such as a group. */
export const audienceOf = (members: readonly string[]) =>
  digest(JSON.stringify([...new Set(members)].sort())).slice(0, 16);

export function listRequest(
  sql: SqlStorage,
  { id, expiresAt, audience }: { readonly id: string; readonly expiresAt: number; readonly audience: string },
  members: readonly string[],
) {
  // Requests share few audiences, so this mostly writes nothing.
  for (const member of new Set(members)) joinAudience(sql, member, audience);
  sql.exec("INSERT INTO request_history VALUES(?,?,?,0)", audience, expiresAt, id);
}
/** Whoever answered can read the end of it, also after they left the group that was asked. */
export const joinAudience = (sql: SqlStorage, member: string, audience: string) =>
  sql.exec("INSERT OR IGNORE INTO request_audiences VALUES(?,?)", member, audience);
export const forgetAudiences = (sql: SqlStorage) =>
  sql.exec(
    `DELETE FROM request_audiences WHERE NOT EXISTS
      (SELECT 1 FROM request_history h WHERE h.audience=request_audiences.audience)`,
  );

/** The audiences that this person can belong to now. `""`: requests of an older kitshn, which did not say. */
export function audiencesFor(sql: SqlStorage, graph: Graph, member: MemberId): readonly string[] {
  const mine = callerLeaves(graph, member);
  const names = [...graph.members.keys()].filter(
    (id) => id === member || [...leavesOf(graph, id)].some((leaf) => mine.has(leaf)),
  );
  const found = sql
    .exec<{ audience: string }>(
      "SELECT DISTINCT audience FROM request_audiences WHERE member IN (SELECT value FROM json_each(?))",
      JSON.stringify(names),
    )
    .toArray();
  return ["", ...found.map(({ audience }) => audience)];
}
/** Whether a request is for one of them. */
export const isFor = (sql: SqlStorage, id: string, audiences: readonly string[]) =>
  sql
    .exec<{ audience: string }>(
      "SELECT coalesce(json_extract(frozen,'$.audience'),'') AS audience FROM request_parents WHERE id=?",
      id,
    )
    .toArray()
    .some(({ audience }) => audiences.includes(audience));

export interface Listed {
  readonly expires: number;
  readonly id: string;
}
const newer = (a: Listed, b: Listed) => b.expires - a.expires || (a.id < b.id ? 1 : -1);
/** How many rows of one audience it reads at a time. */
const BATCH = 16;

/**
 * The requests of these audiences from `where` on, newest first, a few at a time. `open`: only those that wait. `failed`:
 * those and the ones that ended without a run.
 */
export function* requestsFor(
  sql: SqlStorage,
  audiences: readonly string[],
  which: "all" | "open" | "failed",
  [where, args]: readonly [string, readonly unknown[]],
): Generator<Listed> {
  const open =
    which === "all"
      ? []
      : sql
          .exec<{ expires: number; id: string }>(
            `SELECT expires_at AS expires, id FROM request_parents WHERE closed IS NULL AND ${where}
              AND coalesce(json_extract(frozen,'$.audience'),'') IN (SELECT value FROM json_each(?))`,
            ...args,
            JSON.stringify(audiences),
          )
          .toArray();
  function* closed(audience: string): Generator<Listed> {
    let [from, bound] = [where, args];
    for (;;) {
      const rows = sql
        .exec<{ expires: number; id: string }>(
          `SELECT expires_at AS expires, id FROM request_history WHERE audience=? AND ${from}
            ${which === "failed" ? "AND failed=1" : ""} ORDER BY expires_at DESC, id DESC LIMIT ${BATCH}`,
          audience,
          ...bound,
        )
        .toArray();
      yield* rows;
      const last = rows.at(-1);
      if (rows.length < BATCH || !last) return;
      [from, bound] = ["(expires_at,id) < (?,?)", [last.expires, last.id]];
    }
  }
  const lists = [
    open.sort(newer)[Symbol.iterator](),
    ...(which === "open" ? [] : audiences.map((audience) => closed(audience))),
  ];
  const heads = lists.map((list) => list.next());
  for (;;) {
    let first = -1;
    heads.forEach(({ done, value }, n) => {
      if (!done && (first < 0 || newer(value as Listed, heads[first]!.value as Listed) < 0)) first = n;
    });
    if (first < 0) return;
    yield heads[first]!.value as Listed;
    heads[first] = lists[first]!.next();
  }
}
