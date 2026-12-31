// An owner's no to a new app, to the builds of a recipe, or to a machine that was connected again (`deploys/a-no-holds`).
// With combined approvals, the no of a person whom a share names stands here too, for builds and such a machine only: the
// next run asks them again for a new app. It holds for the same needs of the same repository until somebody lets it ask
// again, or until a yes. No run ends it, because kitshn cannot check who started one, and neither does the end of the
// Member. So it stands in a row of its own: its request goes after a week.
import {
  BY_CALL,
  leftOut,
  line,
  KITSHN_ROOM_ID,
  roomTarget,
  said,
  type ChangeId,
  type Graph,
  type Member,
  type MemberId,
  type OwnerNo,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Schema } from "effect";
import { callOp, PluginError } from "../plugins/contract.ts";
import { Writer } from "./changes.ts";
import type { AskedApp, RepoApp } from "./first-deploy.ts";
import { commit } from "./op.ts";
import { loadGraph } from "./graph.ts";
import { publicName } from "./shown-members.ts";
import { holdsTopRoom, onTopRoom, READ_MAP } from "./top-room.ts";

/** In place of a question: "Approve once" is a no to the shares of a new app only, until people approve shares for it. */
const SHARES = "shares";
const A_NO = `asked<>'${SHARES}'`;

export interface No {
  readonly caller: string;
  /** Its request, for as long as kitshn keeps that. */
  readonly request: string;
  /** Who said it. null: an older kitshn did not note that. */
  readonly by: string | null;
  readonly at: number;
}

/** The name of an app without its repository, for a no from before kitshn kept words for it. */
const nameOf = (key: string) => key.slice(key.indexOf(":") + 1);
export const keepNo = (sql: SqlStorage, { key, asked, what }: AskedApp, no: No) =>
  sql.exec(
    "INSERT OR REPLACE INTO app_noes(app,asked,caller,request,by_member,at,text) VALUES(?,?,?,?,?,?,?)",
    key,
    asked,
    no.caller,
    no.request,
    no.by,
    no.at,
    what ?? nameOf(key),
  );
type Held = { request: string; at: number };
export const noOf = (
  sql: SqlStorage,
  { key, asked, askedBefore = asked }: Pick<RepoApp, "key" | "asked" | "askedBefore">,
): Held | null =>
  sql
    .exec<Held>(
      "SELECT request, at FROM app_noes WHERE app=? AND asked IN (?,?) ORDER BY at DESC LIMIT 1",
      key,
      asked,
      askedBefore,
    )
    .toArray()[0] ?? null;
/** `asked`: only for this question. A yes ends every no to the app. */
export const endNo = (sql: SqlStorage, app: string, asked?: string) =>
  asked === undefined
    ? sql.exec(`DELETE FROM app_noes WHERE app=? AND ${A_NO}`, app)
    : sql.exec("DELETE FROM app_noes WHERE app=? AND asked=?", app, asked);

/** A request of several people closed: a no stays, and a yes ends one. */
export function noteNo(sql: SqlStorage, request: string): void {
  const [row] = sql
    .exec<{ caller: string; closed: string; at: number; app: string; by: string | null }>(
      `SELECT p.caller, p.closed, p.closed_at AS at, json_extract(r.projection,'$.newApp') AS app,
         (SELECT json_extract(decision,'$.leaf') FROM request_answers WHERE parent=p.id
            AND json_extract(decision,'$.action')='deny') AS by
       FROM request_parents p JOIN request_operation_refs r ON r.parent=p.id
       WHERE p.id=? AND p.closed IN ('denied','consumed') AND json_type(r.projection,'$.newApp')='object'`,
      request,
    )
    .toArray();
  if (!row) return;
  const app = JSON.parse(row.app) as AskedApp;
  if (row.closed === "consumed") endNo(sql, app.key);
  else keepNo(sql, app, { caller: row.caller, request, by: row.by, at: row.at });
}
export const isNo = (sql: SqlStorage, request: string) =>
  sql.exec(`SELECT 1 FROM app_noes WHERE request=? AND ${A_NO}`, request).toArray().length > 0;

/** Everybody approved a new app whose page names shares: as it says, or one of them without the shares. */
export function noteShares(
  sql: SqlStorage,
  app: string,
  request: string,
  no: Pick<No, "caller" | "at">,
): void {
  const once = "SELECT 1 FROM request_answers WHERE parent=? AND json_extract(decision,'$.without')='shares'";
  if (sql.exec(once, request).toArray().length === 0) endNo(sql, app, SHARES);
  else keepNo(sql, { key: app, asked: SHARES }, { ...no, request, by: null });
}
export const sharesLeftOut = (sql: SqlStorage, app: string): boolean =>
  sql.exec("SELECT 1 FROM app_noes WHERE app=? AND asked=?", app, SHARES).toArray().length > 0;

const ASK_AGAIN = "deploy.ask_again";
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
/** What a push reads, and whoever reads the request that got the no. It names no person: not everybody may see them. */
export const noHolds = ({ request, at }: { readonly request: string; readonly at?: number }) =>
  `somebody who may decide said no to this${at === undefined ? "" : ` on ${dayOf(at)}`}, so no run of this repository asks again. To go on, change what the recipe needs, or let it ask again: kitshn op ${ASK_AGAIN} '${JSON.stringify({ request })}'. An owner can also do that in Who, on the Member of this repository.`;

type Kept = {
  app: string;
  request: string;
  caller: string;
  by_member: string | null;
  at: number;
  text: string;
};
const reposOf = (sql: SqlStorage) =>
  sql
    .exec<{ id: string; repo: string | null }>(
      "SELECT id, json_extract(body,'$.repoId') AS repo FROM members WHERE verifier='repo'",
    )
    .toArray();
/** The Member that a repository has now. The one that asked can be gone, and its name can belong to another repository. */
function holders(
  sql: SqlStorage,
  repos = reposOf(sql),
): (no: Pick<Kept, "app" | "caller">) => string | undefined {
  return ({ app, caller }) => {
    const own = repos.filter(({ repo }) => repo === app.slice(0, app.indexOf(":")));
    const asked = repos.find(({ id }) => id === caller);
    return own.find(({ id }) => id === caller)?.id ?? own[0]?.id ?? (asked?.repo ? undefined : asked?.id);
  };
}
/** The noes of the Members that this viewer sees. Only who may take one back reads what the repository asked for. */
export function noesFor(
  sql: SqlStorage,
  graph: Graph,
  viewer: MemberId,
  members: readonly Member[],
  now: number,
): readonly OwnerNo[] {
  if (sql.exec("SELECT 1 FROM app_noes LIMIT 1").toArray().length === 0) return [];
  const seen = new Set<string>(members.map(({ id }) => id));
  const repos = reposOf(sql);
  const mine = repos.filter(({ id }) => seen.has(id));
  // A no stays when its repository goes, so this reads only those of the repositories that the viewer sees. The second
  // part is for a repository from before kitshn kept its number.
  const rows = sql
    .exec<Kept>(
      `SELECT app, request, caller, by_member, at, text FROM json_each(?1) r CROSS JOIN app_noes
         WHERE app >= r.value||':' AND app < r.value||';' AND ${A_NO}
       UNION SELECT app, request, caller, by_member, at, text FROM app_noes
         WHERE ?2 != '[]' AND caller IN (SELECT value FROM json_each(?2)) AND ${A_NO} ORDER BY at DESC`,
      JSON.stringify(mine.flatMap(({ repo }) => repo ?? [])),
      JSON.stringify(mine.flatMap(({ id, repo }) => (repo === null ? [id] : []))),
    )
    .toArray();
  const call = { caller: viewer, passkey: true, requirements: [onTopRoom(ASK_AGAIN)] };
  const decides = evaluateRule(graph, call, now).verdict !== "refuse";
  // The words name apps, machines and addresses. A share for this operation alone does not show those.
  const reads = holdsTopRoom(graph, viewer, READ_MAP, now);
  const holder = holders(sql, repos);
  return rows.flatMap((no) => {
    const { request, by_member: by, at, text } = no;
    const memberId = holder(no);
    if (memberId === undefined || !seen.has(memberId)) return [];
    return [
      {
        request,
        memberId: memberId as MemberId,
        by: by !== null && seen.has(by) ? (by as MemberId) : null,
        at,
        text: !decides ? null : reads ? text : "Something that you may not see all of.",
      },
    ];
  });
}

/** `deploy.ask_again`: takes one no away, and gives nothing. */
export const askAgain = (
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  changed: (changeId: ChangeId) => void,
) => {
  const { sql } = storage;
  const kept = (request: string) =>
    sql
      .exec<Kept & { asked: string }>(`SELECT * FROM app_noes WHERE request=? AND ${A_NO}`, request)
      .toArray()[0];
  const found = (request: string) => {
    const no = kept(request);
    if (!no) throw new PluginError("not-found", "There is no such no any more. The repository can ask.");
    return no;
  };
  return callOp({
    description:
      "Take back a no to what a repository asked for: a new app, the builds of its recipe, or an app on a machine that was connected again. The next run asks again, and somebody still has to say yes. `request` is in `noes` of state.read, with the Member of the repository.",
    input: Schema.Struct({ request: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)) }),
    output: Schema.Struct({ changeId: Schema.String }),
    level: "control",
    requires: () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" as const }],
    ask: { text: "let a repository ask again after a no" },
    beforeAsk: ({ request }) => void found(request),
    shows: { request: leftOut("The page says what the request asked for and when somebody said no.") },
    oneTimeReview: ({ request }, _binding, memberId) => {
      const no = found(request);
      const graph = loadGraph(sql);
      const who = publicName(graph, holders(sql)(no) ?? no.caller);
      const reads = holdsTopRoom(graph, memberId, READ_MAP, Date.now());
      return ({ map }) => [
        line.decides(
          reads && map
            ? said`${who} may ask again for this: ${no.text}`.text
            : said`${who} may ask again for something that not everybody here may see. Who says what it was, on that Member.`
                .text,
        ),
        line.decides(said`Somebody who may decide said no to it on ${dayOf(no.at)}.`.text),
        line.change("This gives nothing by itself. The next run asks, and somebody has to say yes."),
      ];
    },
    after: BY_CALL,
    run: async ({ caller, now }, { request }) => {
      const changeId = storage.transactionSync(() => {
        const no = found(request);
        endNo(sql, no.app, no.asked);
        return commit(
          sql,
          new Writer(sql),
          caller.memberId,
          `${ASK_AGAIN} ${holders(sql)(no) ?? no.caller} ${nameOf(no.app)}`,
          now,
          null,
        );
      });
      changed(changeId);
      return { changeId };
    },
  });
};
