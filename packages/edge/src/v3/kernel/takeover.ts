// "Take over the address": an owner lets kitshn detach one address from one Worker that kitshn did not make. The
// approval names both, because they are what the owner reviewed. It waits in `plugin_kv` for the next reconciler run
// and is gone before that run asks Cloudflare to detach the address, so it never does so twice.
import type { MemberId } from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { decodeError } from "../reconcile/engine.ts";
import { Writer } from "./changes.ts";
import { commit, pauseModeOf } from "./op.ts";
import { error, PASSKEY_PREFIX } from "./router.ts";

const KIND = "address-takeover";
/** An approval that no run could use ends after this time, so an old one never acts on a later state. */
const TTL_MS = 60 * 60_000;

const Approval = Schema.fromJsonString(Schema.Struct({ worker: Schema.String, expiresAt: Schema.Int }));
const decode = (blob: ArrayBuffer) => Schema.decodeUnknownSync(Approval)(new TextDecoder().decode(blob));

const PATH = new RegExp(`^(?:/api/|${PASSKEY_PREFIX})addresses/([a-z0-9.-]+)/take-over$`);
/** The address of an owner route `addresses/<host>/take-over`, or null for another path. */
export const takeoverHost = (path: string): string | null => PATH.exec(path)?.[1] ?? null;
export const TakeoverInput = Schema.Struct({ worker: Schema.String });

/** The Worker that an owner lets go of this address, while the approval waits. */
export function approvedWorker(sql: SqlStorage, host: string, now: number): string | null {
  const blob = store.getPluginKv(sql, KIND, host);
  const approval = blob === null ? null : decode(blob);
  return approval !== null && approval.expiresAt > now ? approval.worker : null;
}

/** Stores the approval. It refuses what the owner did not see: another Worker, or an address that has none now. */
export function approveTakeover(
  storage: DurableObjectStorage,
  host: string,
  worker: string,
  viewer: MemberId,
  now: number,
): Response | null {
  return storage.transactionSync(() => {
    const { sql } = storage;
    const holder = decodeError(store.getCfObject(sql, "dns", host)?.error ?? null)?.holder;
    if (holder === undefined) return error(404, "not-found", `No other Worker holds ${host} now.`);
    if (holder.worker !== worker)
      return error(
        409,
        "invalid",
        `The Worker ${holder.worker} holds ${host} now, not ${worker}. Look again.`,
      );
    if (!holder.offer) return error(409, "refused", `kitshn cannot take ${host} over from ${worker} now.`);
    if (pauseModeOf(sql) !== "off") return error(423, "paused", "kitshn is paused. Resume it first.");
    const approval = JSON.stringify({ worker, expiresAt: now + TTL_MS });
    store.putPluginKv(sql, KIND, host, new TextEncoder().encode(approval).buffer);
    commit(sql, new Writer(sql), viewer, `address.take_over ${host} ${worker}`, now, null);
    return null;
  });
}

/** The approvals for one reconciler run. The address tries at once: its hourly wait began before anybody approved it. */
export function takeoversFor(sql: SqlStorage, now: number) {
  /** When each approval that waited before this run expires, which tells it from one that lands during the run. */
  const waited = new Map<string, number>();
  const rows = sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      KIND,
    )
    .toArray();
  for (const { scope_key: host, blob } of rows) {
    const approval = decode(blob);
    if (approval.expiresAt <= now) {
      store.deletePluginKv(sql, KIND, host);
      continue;
    }
    waited.set(host, approval.expiresAt);
    const row = store.getCfObject(sql, "dns", host);
    if (row !== null && row.retryAt !== null && decodeError(row.error)?.refused)
      store.putCfObject(sql, { ...row, retryAt: null });
  }
  let ended = false;
  return {
    // The time of this question counts, not that of the run: Cloudflare can take long to say who holds the address.
    approved: (host: string, worker: string) => approvedWorker(sql, host, Date.now()) === worker,
    spend(host: string) {
      store.deletePluginKv(sql, KIND, host);
      ended = true;
    },
    /**
     * Ends each approval that the answer of Cloudflare made pointless, as when nobody holds the address any more. One
     * stays while kitshn is paused, had no calls left or got no clear answer. Returns whether one ended in this run.
     */
    settle(): boolean {
      for (const [host, expiresAt] of waited) {
        const row = store.getCfObject(sql, "dns", host);
        const failure = decodeError(row?.error ?? null);
        if (failure !== null && (!failure.refused || row?.retryAt === null)) continue;
        const blob = store.getPluginKv(sql, KIND, host);
        // The owner approved it again during the run.
        if (blob === null || decode(blob).expiresAt !== expiresAt) continue;
        store.deletePluginKv(sql, KIND, host);
        ended = true;
      }
      return ended;
    },
  };
}
