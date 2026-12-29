// An owner's no to a new app, to the builds of a recipe, or to a machine that was connected again (`deploys/a-no-holds`).
// It holds for the same question of the same repository until somebody starts a run by hand, or until a yes. So it stands
// in a row of its own: its request goes after a week, and it must not end with that.
import type { AskedApp } from "./first-deploy.ts";

export interface No {
  readonly caller: string;
  /** Its request, for as long as kitshn keeps that. */
  readonly request: string;
  /** Who said it. null: an older kitshn did not note that. */
  readonly by: string | null;
  readonly at: number;
  /** What the repository asked for. */
  readonly text: string;
}
type Row = { run: string; attempt: number };

export const keepNo = (sql: SqlStorage, { key, asked, runId, attempt }: AskedApp, no: No) =>
  sql.exec(
    "INSERT OR REPLACE INTO app_noes(app,asked,caller,request,by_member,at,text,run,attempt) VALUES(?,?,?,?,?,?,?,?,?)",
    key,
    asked,
    no.caller,
    no.request,
    no.by,
    no.at,
    no.text,
    runId,
    attempt,
  );
/** The run that asked when an owner said no to this. */
export const noOf = (sql: SqlStorage, app: { readonly key: string; readonly asked: string }): Row | null =>
  sql
    .exec<Row>("SELECT run, attempt FROM app_noes WHERE app=? AND asked=?", app.key, app.asked)
    .toArray()[0] ?? null;
/** `asked`: only for this question. A yes ends every no to the app. */
export const endNo = (sql: SqlStorage, app: string, asked?: string) =>
  asked === undefined
    ? sql.exec("DELETE FROM app_noes WHERE app=?", app)
    : sql.exec("DELETE FROM app_noes WHERE app=? AND asked=?", app, asked);

/** A request of several people closed: a no stays, and a yes ends one. */
export function noteNo(sql: SqlStorage, request: string): void {
  const [row] = sql
    .exec<{ caller: string; closed: string; at: number; app: string; text: string; by: string | null }>(
      `SELECT p.caller, p.closed, p.closed_at AS at, json_extract(r.projection,'$.newApp') AS app,
         json_extract(r.projection,'$.review.spec.text') AS text,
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
  else keepNo(sql, app, { caller: row.caller, request, by: row.by, at: row.at, text: row.text });
}
