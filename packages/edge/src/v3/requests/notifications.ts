import type { MemberId } from "@kitshn/core/client";
import { askUrl } from "../kernel/asks.ts";
import { devicesOf, viewerMutes, type PushDeviceTarget } from "../kernel/parity.ts";
import { CALLS_PER_RUN } from "../reconcile/engine.ts";
import type { Kernel } from "./adapter.ts";

type Change = Omit<Parameters<Kernel["stage"]>[0], "ready">;
type Prompt = { parent: string; row_id: string; member: MemberId; nonce: string; pending: string };

// Store device IDs, never subscription credentials. Retain a sent marker until the row
// changes so rechecking another principal's eligibility cannot page the same person again.
export function stagePrompts(sql: SqlStorage, change: Change, now: number) {
  const parent = change.requestId;
  if (change.dismiss.length)
    sql.exec(
      "DELETE FROM request_prompts WHERE parent=? AND row_id IN (SELECT value FROM json_each(?))",
      parent,
      JSON.stringify(change.dismiss),
    );
  for (const { rowId, nonce, leaves } of change.prompts) {
    const audience = JSON.stringify(leaves);
    sql.exec(
      `DELETE FROM request_prompts WHERE parent=? AND row_id=?
      AND (nonce<>? OR member NOT IN (SELECT value FROM json_each(?)))`,
      parent,
      rowId,
      nonce,
      audience,
    );
    const pending = sql.exec<{ member: MemberId }>(
      `SELECT value AS member FROM json_each(?)
      EXCEPT SELECT member FROM request_prompts WHERE parent=? AND row_id=?`,
      audience,
      parent,
      rowId,
    );
    for (const { member } of pending.toArray()) {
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
    path: askUrl(null, id) + "?request=1",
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
    const deliveries: { id: string; target: PushDeviceTarget }[] = [];
    const queue = sql
      .exec<Prompt>(
        "SELECT parent,row_id,member,nonce,pending FROM request_prompts WHERE due<=? ORDER BY due LIMIT ?",
        now,
        limit,
      )
      .toArray();
    for (const p of queue) {
      if (deliveries.length >= limit) break;
      const { parent, row_id, member, nonce } = p;
      const current = () =>
        sql
          .exec<{ pending: string }>(
            `SELECT q.pending FROM request_prompts q JOIN request_parents r ON r.id=q.parent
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
          .toArray()[0]?.pending;
      const pending =
        current() && viewerMutes(sql, member, now).ask === undefined && eligible(p) && current();
      if (!pending) {
        sql.exec(
          "UPDATE request_prompts SET pending='[]',due=NULL WHERE parent=? AND row_id=? AND member=? AND nonce=? AND due IS NOT NULL",
          parent,
          row_id,
          member,
          nonce,
        );
        continue;
      }
      const ids = new Set<string>(JSON.parse(pending));
      const targets = devicesOf(sql, [member]).filter((t) => ids.has(t.device.id));
      const claimed = new Set<string>();
      for (const target of targets) {
        if (deliveries.length >= limit) break;
        claimed.add(target.device.id);
        deliveries.push({ id: parent, target });
      }
      // A push opens the entire Ask. Retire claimed devices across rows, including those
      // outside this batch. Keep other devices pending even if their row cannot page yet.
      const siblings = sql.exec<Pick<Prompt, "row_id" | "pending">>(
        "SELECT row_id,pending FROM request_prompts WHERE parent=? AND member=? AND due<=?",
        parent,
        member,
        now,
      );
      for (const row of siblings.toArray()) {
        const remaining: string[] =
          row.row_id === row_id ? targets.map((t) => t.device.id) : JSON.parse(row.pending);
        const unsent = remaining.filter((id) => !claimed.has(id));
        if (row.row_id !== row_id && remaining.length === unsent.length) continue;
        sql.exec(
          "UPDATE request_prompts SET pending=?,due=? WHERE parent=? AND row_id=? AND member=?",
          JSON.stringify(unsent),
          unsent.length ? now : null,
          parent,
          row.row_id,
          member,
        );
      }
    }
    return deliveries;
  });
}
