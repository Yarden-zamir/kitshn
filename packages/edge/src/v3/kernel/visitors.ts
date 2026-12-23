// `access/signed-in`: the visitors that an owner blocked, one row of `plugin_kv` for each. They live here and not in the
// Site, because the kernel answers each request of a page, and because the data of a Site can go back in time.
import type { CardId } from "@kitshn/core";
import * as store from "../db/store.ts";

const KIND = "site-block";
/** The ID of a card holds no `/`. */
const keyOf = (cardId: CardId, visitorId: string) => `${cardId}/${visitorId}`;

export const isBlocked = (sql: SqlStorage, cardId: CardId, visitorId: string): boolean =>
  store.getPluginKv(sql, KIND, keyOf(cardId, visitorId)) !== null;

export const block = (sql: SqlStorage, cardId: CardId, visitorId: string, at: number): void =>
  store.putPluginKv(
    sql,
    KIND,
    keyOf(cardId, visitorId),
    new TextEncoder().encode(JSON.stringify({ at })).buffer as ArrayBuffer,
  );

export const unblock = (sql: SqlStorage, cardId: CardId, visitorId: string): void =>
  store.deletePluginKv(sql, KIND, keyOf(cardId, visitorId));

/** `0` is the character after `/`. */
const OF_CARD = "plugin_kind = ? AND scope_key > ? || '/' AND scope_key < ? || '0'";

export interface BlockedVisitor {
  readonly id: string;
  readonly at: number;
}

/** The blocked visitors of a Site, the newest first. */
export const blockedVisitors = (sql: SqlStorage, cardId: CardId): BlockedVisitor[] =>
  sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      `SELECT scope_key, blob FROM plugin_kv WHERE ${OF_CARD}`,
      KIND,
      cardId,
      cardId,
    )
    .toArray()
    .map(({ scope_key, blob }) => ({
      id: scope_key.slice(cardId.length + 1),
      at: (JSON.parse(new TextDecoder().decode(blob)) as { readonly at: number }).at,
    }))
    .sort((a, b) => b.at - a.at);

/** The Site and its data are gone for good. */
export const forgetBlocks = (sql: SqlStorage, cardId: CardId): void =>
  void sql.exec(`DELETE FROM plugin_kv WHERE ${OF_CARD}`, KIND, cardId, cardId);
