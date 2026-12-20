import type { MemberId } from "@kitshn/core/client";
import { devicesOf, viewerMutes, type PushDeviceTarget } from "../kernel/parity.ts";
import { CALLS_PER_RUN } from "../reconcile/engine.ts";
import type { Kernel } from "./adapter.ts";

type Change = Parameters<Kernel["stage"]>[0];
type Prompt = { parent: string; row_id: string; member: MemberId; nonce: string; pending: string };

// Store device IDs, never subscription credentials. Retain a sent marker until the row
// changes so rechecking another principal's eligibility cannot page the same person again.
export function stagePrompts(sql: SqlStorage, change: Change, now: number) {
  const parent = change.requestId;
  for (const id of change.dismiss)
    sql.exec("DELETE FROM request_prompts WHERE parent=? AND row_id=?", parent, id);
  for (const { rowId, nonce, leaves } of change.prompts) {
    const pending = new Set(leaves as readonly MemberId[]);
    for (const old of sql
      .exec<Pick<Prompt, "member" | "nonce">>(
        "SELECT member,nonce FROM request_prompts WHERE parent=? AND row_id=?",
        parent,
        rowId,
      )
      .toArray()) {
      if (old.nonce === nonce && pending.delete(old.member)) continue;
      sql.exec(
        "DELETE FROM request_prompts WHERE parent=? AND row_id=? AND member=?",
        parent,
        rowId,
        old.member,
      );
    }
    for (const member of pending) {
      const ids =
        viewerMutes(sql, member, now).ask === undefined
          ? devicesOf(sql, [member]).map((t) => t.device.id)
          : [];
      if (ids.length)
        sql.exec(
          "INSERT INTO request_prompts VALUES(?,?,?,?,?,?)",
          parent,
          rowId,
          member,
          nonce,
          JSON.stringify(ids),
          now,
        );
    }
  }
}

export function nextPromptDue(sql: SqlStorage) {
  return sql
    .exec<{ due: number | null }>("SELECT min(due) AS due FROM request_prompts WHERE due IS NOT NULL")
    .one().due;
}

export function requestMessage(id: string) {
  return {
    id: "request:" + id,
    tag: "request:" + id,
    title: "Kitshn",
    body: "A request needs your attention.",
    path: "/ask/" + encodeURIComponent(id) + "?request=1",
  };
}

// The authority refreshes eligibility in the same transaction as claiming the delivery.
// A failed send can still be recovered through the inbox. Never retry an uncertain push.
export function claimPrompts(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  now: number,
  budget: number,
  eligible: (p: Readonly<Prompt>) => boolean,
) {
  if (!Number.isSafeInteger(budget) || budget <= 0) return [];
  const limit = Math.min(CALLS_PER_RUN, budget);
  return storage.transactionSync(() => {
    const sql = storage.sql;
    const deliveries = new Map<string, { id: string; target: PushDeviceTarget }>();
    const queue = sql
      .exec<Prompt>(
        "SELECT parent,row_id,member,nonce,pending FROM request_prompts WHERE due<=? ORDER BY due LIMIT ?",
        now,
        limit,
      )
      .toArray();
    for (const p of queue) {
      if (deliveries.size >= limit) break;
      const { parent, row_id, member, nonce } = p;
      const current = () =>
        sql
          .exec(
            `SELECT 1 FROM request_prompts q JOIN request_parents r ON r.id=q.parent
      JOIN request_rows w ON w.parent=q.parent AND w.id=q.row_id
      WHERE q.parent=? AND q.row_id=? AND q.member=? AND q.nonce=? AND w.nonce=q.nonce
      AND r.closed IS NULL AND r.expires_at>? AND q.due<=?
      AND NOT EXISTS(SELECT 1 FROM request_answers a WHERE a.parent=q.parent AND a.row_id=q.row_id)`,
            parent,
            row_id,
            member,
            nonce,
            now,
            now,
          )
          .toArray().length > 0;
      const remaining: string[] = [];
      if (current() && viewerMutes(sql, member, now).ask === undefined && eligible(p) && current()) {
        const ids = new Set(JSON.parse(p.pending) as string[]);
        for (const target of devicesOf(sql, [member])) {
          if (!ids.has(target.device.id)) continue;
          const key = JSON.stringify([parent, member, target.device.id]);
          if (deliveries.has(key)) continue;
          if (deliveries.size < limit) deliveries.set(key, { id: parent, target });
          else remaining.push(target.device.id);
        }
      }
      sql.exec(
        "UPDATE request_prompts SET pending=?,due=? WHERE parent=? AND row_id=? AND member=? AND nonce=?",
        JSON.stringify(remaining),
        remaining.length ? now : null,
        parent,
        row_id,
        member,
        nonce,
      );
    }
    return [...deliveries.values()];
  });
}
