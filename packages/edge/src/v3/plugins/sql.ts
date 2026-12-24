// The ports of the edge plugins, backed by the v3 Durable Object tables. The kernel builds the plugins with these.
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { toCard } from "../kernel/graph.ts";
import type { CardId } from "@kitshn/core";
import { defaultScriptName, type CfKvStore } from "./cf-app.ts";
import type { CardReader } from "./contract.ts";
import type { AllowedRuns } from "./github.ts";
import type { ValueRows } from "./stores.ts";

export const sqlCards = (sql: SqlStorage): CardReader => ({
  get(id) {
    const card = store.getCard(sql, id);
    return card === null ? null : toCard(card);
  },
});

/**
 * The cards that claim the Worker script `script`: a `cf-worker` workload that names it, or a card whose default script
 * name (`defaultScriptName`) it is.
 */
export const sqlWorkerScriptOwners =
  (sql: SqlStorage) =>
  (script: string): CardId[] =>
    sql
      .exec<{ id: string; driver: SqlStorageValue; script: SqlStorageValue }>(
        `SELECT c.id AS id, json_extract(w.config, '$.driver') AS driver, json_extract(w.config, '$.script') AS script
         FROM cards c LEFT JOIN card_capabilities w ON w.card_id = c.id AND w.capability = 'workload'`,
      )
      .toArray()
      .filter(
        (row) => (row.driver === "cf-worker" && row.script === script) || defaultNameOf(row.id) === script,
      )
      .map((row) => row.id as CardId);

const defaultNameOf = (cardId: string) => {
  try {
    return defaultScriptName(cardId as CardId);
  } catch {
    return null;
  }
};

export const sqlValues = (sql: SqlStorage): ValueRows => ({
  get: (cardId, key) => store.getValue(sql, cardId, key),
  put: (value) => store.putValue(sql, value),
  delete: (cardId, key) => store.deleteValue(sql, cardId, key),
  keyKinds: (cardId) => store.valueKeyKinds(sql, cardId),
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

/** The KV namespace IDs of `cf-app` cards, in `plugin_kv`. */
export const sqlCfKv = (sql: SqlStorage): CfKvStore => {
  const encode = (text: string): ArrayBuffer => {
    const bytes = new TextEncoder().encode(text);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  };
  return {
    get(cardId, name) {
      const stored = store.getPluginKv(sql, CF_KV_KIND, `${cardId}/${name}`);
      return stored === null ? null : new TextDecoder().decode(stored);
    },
    put(cardId, name, namespaceId) {
      store.putPluginKv(sql, CF_KV_KIND, `${cardId}/${name}`, encode(namespaceId));
    },
    list(cardId) {
      const prefix = `${cardId}/`;
      return sql
        .exec<{ scope_key: string; blob: ArrayBuffer }>(
          "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ? AND scope_key >= ? AND scope_key < ?",
          CF_KV_KIND,
          prefix,
          `${cardId}0`,
        )
        .toArray()
        .map((row) => ({
          name: row.scope_key.slice(prefix.length),
          namespaceId: new TextDecoder().decode(row.blob),
        }));
    },
    removeExact(cardId, name, namespaceId) {
      sql.exec(
        "DELETE FROM plugin_kv WHERE plugin_kind=? AND scope_key=? AND blob=?",
        CF_KV_KIND,
        cardId + "/" + name,
        encode(namespaceId),
      );
    },
    removeAll(cardId) {
      sql.exec(
        "DELETE FROM plugin_kv WHERE plugin_kind = ? AND scope_key >= ? AND scope_key < ?",
        CF_KV_KIND,
        `${cardId}/`,
        `${cardId}0`,
      );
    },
  };
};
