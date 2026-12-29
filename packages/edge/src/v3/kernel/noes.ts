// An owner's no to a new app, to the builds of a recipe, or to a machine that was connected again (`deploys/a-no-holds`).
// It holds for the same question of the same repository until somebody starts a run by hand, or until a yes. So it stands
// in a row of its own: its request goes after a week, and it must not end with that.
import {
  BY_CALL,
  evaluateRule,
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
import { Schema } from "effect";
import { callOp, PluginError } from "../plugins/contract.ts";
import { Writer } from "./changes.ts";
import type { AskedApp } from "./first-deploy.ts";
import { commit } from "./op.ts";
import { loadGraph } from "./graph.ts";
import { publicName } from "./shown-members.ts";
import { onTopRoom } from "./top-room.ts";

export interface No {
  readonly caller: string;
  /** Its request, for as long as kitshn keeps that. */
  readonly request: string;
  /** Who said it. null: an older kitshn did not note that. */
  readonly by: string | null;
  readonly at: number;
}
type Row = { run: string; attempt: number; at: number };

/** The name of an app without its repository, for a no from before kitshn kept words for it. */
const nameOf = (key: string) => key.slice(key.indexOf(":") + 1);
export const keepNo = (sql: SqlStorage, { key, asked, runId, attempt, what }: AskedApp, no: No) =>
  sql.exec(
    "INSERT OR REPLACE INTO app_noes(app,asked,caller,request,by_member,at,text,run,attempt) VALUES(?,?,?,?,?,?,?,?,?)",
    key,
    asked,
    no.caller,
    no.request,
    no.by,
    no.at,
    what ?? nameOf(key),
    runId,
    attempt,
  );
/** The run that asked when an owner said no to this. */
export const noOf = (sql: SqlStorage, app: { readonly key: string; readonly asked: string }): Row | null =>
  sql
    .exec<Row>("SELECT run, attempt, at FROM app_noes WHERE app=? AND asked=?", app.key, app.asked)
    .toArray()[0] ?? null;
/** `asked`: only for this question. A yes ends every no to the app. */
export const endNo = (sql: SqlStorage, app: string, asked?: string) =>
  asked === undefined
    ? sql.exec("DELETE FROM app_noes WHERE app=?", app)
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
  sql.exec("SELECT 1 FROM app_noes WHERE request=?", request).toArray().length > 0;

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
/** What a push reads, and whoever reads the request that got the no. It names no person: not everybody may see them. */
export const noHolds = (at: number | null) =>
  `the owner said no to this${at === null ? "" : ` on ${dayOf(at)}`}, so a new push does not ask again. To go on, start the run again by hand, or change what the recipe asks for. An owner can also let it ask again: in Who, on the Member of this repository.`;

const ASK_AGAIN = "deploy.ask_again";
type Kept = { request: string; caller: string; by_member: string | null; at: number; text: string };
/** The noes of the Members that this viewer sees. Only who may take one back reads what the repository asked for. */
export function noesFor(
  sql: SqlStorage,
  graph: Graph,
  viewer: MemberId,
  members: readonly Member[],
  now: number,
): readonly OwnerNo[] {
  const rows = sql
    .exec<Kept>("SELECT request, caller, by_member, at, text FROM app_noes ORDER BY at DESC")
    .toArray();
  if (rows.length === 0) return [];
  const seen = new Set<string>(members.map(({ id }) => id));
  const call = { caller: viewer, passkey: true, requirements: [onTopRoom(ASK_AGAIN)] };
  const decides = evaluateRule(graph, call, now).verdict !== "refuse";
  return rows.flatMap(({ request, caller, by_member: by, at, text }) =>
    seen.has(caller)
      ? [
          {
            request,
            memberId: caller as MemberId,
            by: by !== null && seen.has(by) ? (by as MemberId) : null,
            at,
            text: decides ? text : null,
          },
        ]
      : [],
  );
}

/** `deploy.ask_again`: takes one no away, and gives nothing. */
export const askAgain = (
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  changed: (changeId: ChangeId) => void,
) => {
  const { sql } = storage;
  const kept = (request: string) =>
    sql
      .exec<Kept & { app: string; asked: string }>("SELECT * FROM app_noes WHERE request=?", request)
      .toArray()[0];
  const found = (request: string) => {
    const no = kept(request);
    if (!no) throw new PluginError("not-found", "There is no such no any more. The repository can ask.");
    return no;
  };
  return callOp({
    description:
      "Take back an owner's no to what a repository asked for: a new app, the builds of its recipe, or an app on a machine that was connected again. The next push asks again, and somebody still has to say yes. `request` is in `noes` of state.read, with the Member of the repository.",
    input: Schema.Struct({ request: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)) }),
    output: Schema.Struct({ changeId: Schema.String }),
    level: "control",
    requires: () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" as const }],
    ask: { text: "let a repository ask again after a no" },
    beforeAsk: ({ request }) => void found(request),
    shows: { request: leftOut("The page says what the request asked for and when an owner said no.") },
    oneTimeReview: ({ request }) => {
      const no = found(request);
      return [
        line.decides(said`${publicName(loadGraph(sql), no.caller)} may ask again for this: ${no.text}`.text),
        line.decides(said`An owner said no to it on ${dayOf(no.at)}.`.text),
        line.change("This gives nothing by itself. The next push asks, and somebody has to say yes."),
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
          `${ASK_AGAIN} ${no.caller} ${nameOf(no.app)}`,
          now,
          null,
        );
      });
      changed(changeId);
      return { changeId };
    },
  });
};
