// What a workflow run may do besides its deploy: people approved the deploy, and the same run is the same commit.
import { deployOperations, line, type AskLine, type Graph, type Requirement } from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import * as store from "../db/store.ts";
import { repoRunOf } from "./asks.ts";
import { limitedShare } from "./limited-share.ts";

const DAY = 24 * 60 * 60 * 1000;
const STORES: readonly string[] = [
  ...deployOperations,
  "service.publish",
  "service.apply",
  // A run can also change only what runs by itself.
  "actions.configure",
  "subscriptions.replace",
];
const DEPLOYS = JSON.stringify(STORES);

/**
 * What the page of a workflow run says when its approvals cover the recipe too. Older requests did not say it. It is
 * no input of the call, although it stands in the details (`saysTheSame`).
 */
export const STORES_RECIPE = "Its recipe is stored for the map";
export const recipeLine = (op: string, run: unknown): readonly AskLine[] =>
  run !== undefined && STORES.includes(op) ? [line.detail(STORES_RECIPE)] : [];

/**
 * Whether the caller has each access: of its own, or with a share whose approvals this run used for a deploy of that app.
 * Known limit: a deploy that failed, or that a newer one replaced, still counts for a day, because the run is the commit
 * that people approved.
 */
export function deployCovers(
  sql: SqlStorage,
  graph: Graph,
  caller: Parameters<typeof repoRunOf>[1] & { readonly passkey: boolean },
  needs: readonly Requirement[],
  op: string,
  now: number,
): boolean {
  const run = repoRunOf(graph, caller);
  if (!run) return false;
  const key = [caller.memberId, now - DAY, run.repoId, run.runId, DEPLOYS, STORES_RECIPE];
  const approved = [
    `SELECT json_extract(spec,'$.requirements') AS needs FROM asks WHERE state='approved' AND caller=?
       AND json_extract(spec,'$.usedAt')>? AND coalesce(json_extract(spec,'$.revoked'),0)=0
       AND json_extract(spec,'$.repoRun.repoId')=? AND json_extract(spec,'$.repoRun.runId')=?
       AND shape IN (SELECT value FROM json_each(?)) AND instr(spec,?)>0`,
    ...(store.identityEnabled(sql)
      ? [
          `SELECT json_extract(projection,'$.review.spec.requirements') AS needs
             FROM request_parents JOIN request_operation_refs ON parent=id WHERE closed='consumed' AND caller=?
             AND closed_at>? AND json_extract(projection,'$.run.repoId')=? AND json_extract(projection,'$.run.runId')=?
             AND json_extract(projection,'$.review.op') IN (SELECT value FROM json_each(?)) AND instr(projection,?)>0`,
        ]
      : []),
  ]
    .flatMap((query) => sql.exec<{ needs: string }>(query, ...key).toArray())
    .flatMap((row) => JSON.parse(row.needs) as Requirement[]);
  return needs.every((need) => {
    const call = { caller: caller.memberId, passkey: caller.passkey, requirements: [need] };
    const { verdict } = evaluateRule(graph, call, now);
    if (verdict === "run") return true;
    const deployed = approved.some((each) => each.targetKind === "card" && each.targetId === need.targetId);
    return (
      deployed && (verdict === "ask" || limitedShare(sql, graph, caller.memberId, [need], now, op) !== null)
    );
  });
}
