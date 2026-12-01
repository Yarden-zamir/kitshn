// The first-owner bootstrap of a fresh v3 Durable Object: the admin card, one person leaf per `OWNER_EMAILS` entry,
// the `owners` set and its permanent `control` Wire on admin, so K-105 holds from the first request.
import { ADMIN_KIND, PRIVATE_ROOM_ID, checkK105 } from "@kitshn/core";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

export const ADMIN_CARD_ID = "admin";
export const OWNERS_SET_ID = "owners";

/** The distinct, lower-case emails of a comma-separated `OWNER_EMAILS`. An entry without `@` is a config error. */
export function ownerEmails(raw: string | undefined): string[] {
  const emails = (raw ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email !== "");
  const bad = emails.find((email) => !email.includes("@"));
  if (bad !== undefined) throw new Error(`OWNER_EMAILS holds "${bad}", which is not an email`);
  return [...new Set(emails)];
}

const isEmpty = (sql: SqlStorage, table: "members" | "cards") =>
  sql.exec<{ id: string }>(`SELECT id FROM ${table} LIMIT 1`).toArray().length === 0;

/**
 * Seeds the owners into a store with no member and no card, in one transaction that K-105 checks.
 */
export function seedOwners(storage: Storage, emails: readonly string[], now: number): void {
  if (emails.length === 0) throw new Error("The owner bootstrap needs at least one email");
  const sql = storage.sql;
  storage.transactionSync(() => {
    if (!isEmpty(sql, "members") || !isEmpty(sql, "cards"))
      throw new Error("The owner bootstrap needs an empty store.");
    store.putCard(sql, {
      id: ADMIN_CARD_ID,
      kind: ADMIN_KIND,
      placeId: null,
      roomId: PRIVATE_ROOM_ID,
      public: false,
      body: {},
    });
    store.putMember(sql, { id: OWNERS_SET_ID, kind: "set", body: { name: "Owners" } });
    for (const email of emails) {
      const id = crypto.randomUUID();
      store.putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: email,
        body: { name: email },
      });
      store.addMemberEdge(sql, OWNERS_SET_ID, id);
    }
    store.putWire(sql, {
      id: crypto.randomUUID(),
      targetKind: "card",
      targetId: ADMIN_CARD_ID,
      who: OWNERS_SET_ID,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const k105 = checkK105(loadGraph(sql), now);
    if (!k105.ok) throw new Error(`The owner bootstrap fails K-105: ${k105.reason}`);
  });
}
