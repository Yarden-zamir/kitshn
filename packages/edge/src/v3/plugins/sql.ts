// The ports of the edge plugins, backed by the v3 Durable Object tables. The kernel builds the plugins with these.
import type { CardId } from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import type { CfKvStore } from "./cf-app.ts";
import type { CardReader } from "./contract.ts";
import type { AllowedRuns } from "./github.ts";
import type { ValueRows } from "./stores.ts";

export const sqlCards = (sql: SqlStorage): CardReader => ({
  get(id) {
    const card = store.getCard(sql, id);
    return card === null ? null : { id: card.id as CardId, kind: card.kind, body: card.body };
  },
});

export const sqlValues = (sql: SqlStorage): ValueRows => ({
  get: (cardId, key) => store.getValue(sql, cardId, key),
  put: (value) => store.putValue(sql, value),
  delete: (cardId, key) => store.deleteValue(sql, cardId, key),
  keys: (cardId) => store.valueKeys(sql, cardId),
});

/** Allowed runs per repo in `plugin_kv`. Known limit: it keeps the newest 50; revisit if owners allow more at once. */
const KEPT_RUNS = 50;
const decodeRuns = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const sqlAllowedRuns = (sql: SqlStorage) => {
  const read = (repo: string): string[] => {
    const blob = store.getPluginKv(sql, "github", `allowed-runs:${repo}`);
    return blob === null ? [] : [...decodeRuns(new TextDecoder().decode(blob))];
  };
  return {
    allow(repo, runId) {
      const runs = [...read(repo).filter((id) => id !== runId), runId].slice(-KEPT_RUNS);
      const bytes = new TextEncoder().encode(JSON.stringify(runs));
      const blob = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(blob).set(bytes);
      store.putPluginKv(sql, "github", `allowed-runs:${repo}`, blob);
    },
    has: (repo: string, runId: string) => read(repo).includes(runId),
  } satisfies AllowedRuns & { has(repo: string, runId: string): boolean };
};

const CF_KV_KIND = "cf-kv";

/** KV namespace IDs of `cf-app` cards in `plugin_kv`, adopting any existing v2 `worker_storage` rows on first read. */
export const sqlCfKv = (sql: SqlStorage): CfKvStore => {
  const hasV2Table = () =>
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worker_storage'").toArray()
      .length > 0;
  const encode = (text: string): ArrayBuffer => {
    const bytes = new TextEncoder().encode(text);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  };
  return {
    get(cardId, name) {
      const stored = store.getPluginKv(sql, CF_KV_KIND, `${cardId}/${name}`);
      if (stored !== null) return new TextDecoder().decode(stored);
      if (!hasV2Table()) return null;
      const [row] = sql
        .exec<{ cf_id: string }>(
          "SELECT cf_id FROM worker_storage WHERE card_id = ? AND kind = 'kv' AND name = ? LIMIT 1",
          cardId,
          name,
        )
        .toArray();
      if (row === undefined || row.cf_id === "") return null;
      store.putPluginKv(sql, CF_KV_KIND, `${cardId}/${name}`, encode(row.cf_id));
      return row.cf_id;
    },
    put(cardId, name, namespaceId) {
      store.putPluginKv(sql, CF_KV_KIND, `${cardId}/${name}`, encode(namespaceId));
    },
    list(cardId) {
      const prefix = `${cardId}/`;
      const rows = sql
        .exec<{ scope_key: string; blob: ArrayBuffer }>(
          "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? AND scope_key >= ? AND scope_key < ?",
          CF_KV_KIND,
          prefix,
          `${cardId}0`,
        )
        .toArray();
      const byName = new Map<string, string>();
      for (const row of rows) {
        byName.set(row.scope_key.slice(prefix.length), new TextDecoder().decode(row.blob));
      }
      if (hasV2Table()) {
        const legacy = sql
          .exec<{ name: string; cf_id: string }>(
            "SELECT name, cf_id FROM worker_storage WHERE card_id = ? AND kind = 'kv'",
            cardId,
          )
          .toArray();
        for (const row of legacy) {
          if (row.cf_id !== "" && !byName.has(row.name)) byName.set(row.name, row.cf_id);
        }
      }
      return [...byName.entries()].map(([name, namespaceId]) => ({ name, namespaceId }));
    },
    removeAll(cardId) {
      const prefix = `${cardId}/`;
      sql.exec(
        "DELETE FROM plugin_kv WHERE plugin_kind = ? AND scope_key >= ? AND scope_key < ?",
        CF_KV_KIND,
        prefix,
        `${cardId}0`,
      );
      if (hasV2Table()) {
        sql.exec("DELETE FROM worker_storage WHERE card_id = ? AND kind = 'kv'", cardId);
      }
    },
  };
};
