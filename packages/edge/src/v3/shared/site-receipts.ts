import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { canonicalJson, RECEIPT_TTL, REQUEST_ID } from "@kitshn/core/client";
import type { SiteSql } from "./site-data.ts";
import type { ReceiptScope } from "@kitshn/core/active-site";

export const RECEIPT_LIMIT = 20_000;
/** One principal, or one guest address (an IPv6 /64), holds at most this share of `RECEIPT_LIMIT`. */
export const RECEIPT_ACTOR_LIMIT = 1_000;
export const PRUNE_BATCH = 64;
export const RECEIPT_SCHEMAS = [
  "CREATE TABLE IF NOT EXISTS site_receipt_state (id INTEGER PRIMARY KEY CHECK(id=1), signing_key TEXT NOT NULL, items INTEGER NOT NULL CHECK(items>=0))",
  "CREATE TABLE IF NOT EXISTS site_receipts (id TEXT PRIMARY KEY, binding TEXT NOT NULL, expires INTEGER NOT NULL, result TEXT NOT NULL) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS site_receipt_expiry ON site_receipts(expires)",
  // Separate tables, so an older writer that inserts a receipt by position still works. Its receipts count globally.
  "CREATE TABLE IF NOT EXISTS site_receipts_actors (actor TEXT PRIMARY KEY, items INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS site_receipts_owners (id TEXT PRIMARY KEY, actor TEXT NOT NULL) WITHOUT ROWID",
  `CREATE TRIGGER IF NOT EXISTS site_receipt_released AFTER DELETE ON site_receipts
    WHEN EXISTS (SELECT 1 FROM site_receipts_owners WHERE id=OLD.id) BEGIN
    UPDATE site_receipts_actors SET items=items-1 WHERE actor=(SELECT actor FROM site_receipts_owners WHERE id=OLD.id);
    DELETE FROM site_receipts_actors WHERE items<=0 AND actor=(SELECT actor FROM site_receipts_owners WHERE id=OLD.id);
    DELETE FROM site_receipts_owners WHERE id=OLD.id;
  END`,
] as const;

type ReceiptResult = import("@kitshn/core/active-site").SiteReceipt;
export type ReceiptCheck =
  | { status: "unknown" | "changed" | "full" | "limit" }
  | { status: "committed"; result: ReceiptResult }
  | { status: "new"; binding: string; expires: number; actor?: string };

type State = { signing_key: string; items: number };
const digest = (key: string, data: unknown) =>
  createHmac("sha256", key).update(canonicalJson(data)).digest("base64url");
const signature = (key: string, scope: ReceiptScope, token: string) =>
  digest(key, ["issue", scope, token]).slice(0, 22);
const state = (sql: SiteSql) =>
  sql.all<State>("SELECT signing_key,items FROM site_receipt_state WHERE id=1")[0];

/** Key a visitor with the Site secret, so storage never holds an address or principal. Null before any issue. */
export function actorKey(sql: SiteSql, quota: string) {
  const current = state(sql);
  return current ? digest(current.signing_key, ["actor", quota]) : null;
}

/** Issue the ID before sending intent. No receipt is allocated until commit. */
export function issueRequest(sql: SiteSql, scope: ReceiptScope, now: number) {
  let current = state(sql);
  if (!current) {
    sql.all("INSERT OR IGNORE INTO site_receipt_state VALUES(1,?,0)", randomBytes(32).toString("base64url"));
    current = state(sql)!;
  }
  const token = "r" + now.toString(36) + "_" + randomBytes(16).toString("base64url");
  return { id: token + signature(current.signing_key, scope, token), expires: now + RECEIPT_TTL };
}

/**
 * Invoke only after the caller has checked the current authority. A lookup never writes. `quota` names the actor whose
 * share a new receipt spends: its principal, or the guest address that rate limits use.
 */
export function checkRequest(
  sql: SiteSql,
  scope: ReceiptScope,
  id: string,
  now: number,
  intent?: unknown,
  quota?: string,
): ReceiptCheck {
  const unknown = { status: "unknown" } as const;
  if (!REQUEST_ID.test(id) || !/^r[0-9a-z]+_[\w-]{44}$/.test(id)) return unknown;
  const token = id.slice(0, -22);
  const issued = parseInt(token.slice(1, token.indexOf("_")), 36);
  const expires = issued + RECEIPT_TTL;
  if (!Number.isSafeInteger(expires) || issued > now || expires <= now) return unknown;
  const current = state(sql);
  if (
    !current ||
    !timingSafeEqual(Buffer.from(id.slice(-22)), Buffer.from(signature(current.signing_key, scope, token)))
  )
    return unknown;
  const record = sql.all<{ binding: string; result: string }>(
    "SELECT binding,result FROM site_receipts WHERE id=?",
    id,
  )[0];
  const binding = intent === undefined ? null : digest(current.signing_key, ["intent", scope, id, intent]);
  if (record) {
    if (binding !== null && binding !== record.binding) return { status: "changed" };
    return { status: "committed", result: JSON.parse(record.result) };
  }
  if (binding === null) return unknown;
  const removed = sql.all(
    "DELETE FROM site_receipts WHERE id IN (SELECT id FROM site_receipts WHERE expires<=? ORDER BY expires LIMIT ?) RETURNING id",
    now,
    PRUNE_BATCH,
  );
  if (removed.length) sql.all("UPDATE site_receipt_state SET items=items-? WHERE id=1", removed.length);
  const actor = quota === undefined ? undefined : actorKey(sql, quota)!;
  if (actor !== undefined) {
    const [held] = sql.all<{ items: number }>("SELECT items FROM site_receipts_actors WHERE actor=?", actor);
    if ((held?.items ?? 0) >= RECEIPT_ACTOR_LIMIT) return { status: "limit" };
  }
  if (current.items - removed.length >= RECEIPT_LIMIT) return { status: "full" };
  return { status: "new", binding, expires, ...(actor === undefined ? {} : { actor }) };
}

/** The caller owns the single transaction around check, effect, outbox and this acknowledgement. */
export function commitRequest(
  sql: SiteSql,
  id: string,
  check: Extract<ReceiptCheck, { status: "new" }>,
  result: ReceiptResult,
) {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) + id.length + check.binding.length + 8 > 1024)
    throw Error("The Site receipt is too large.");
  sql.all("INSERT INTO site_receipts VALUES(?,?,?,?)", id, check.binding, check.expires, json);
  sql.all("UPDATE site_receipt_state SET items=items+1 WHERE id=1");
  if (check.actor === undefined) return;
  sql.all("INSERT INTO site_receipts_owners VALUES(?,?)", id, check.actor);
  sql.all(
    "INSERT INTO site_receipts_actors VALUES(?,1) ON CONFLICT(actor) DO UPDATE SET items=items+1",
    check.actor,
  );
}
