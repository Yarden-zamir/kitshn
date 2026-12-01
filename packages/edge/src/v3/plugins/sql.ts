// The ports of the edge plugins, backed by the v3 Durable Object tables. The kernel builds the plugins with these.
import type { CardId } from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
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
