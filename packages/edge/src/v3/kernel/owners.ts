// The first-owner bootstrap of a fresh v3 Durable Object: one person leaf per `OWNER_EMAILS` entry, the `owners` set
// and its permanent `control` Wire on the top Room (which the schema makes), so K-105 holds from the first request.
import { KITSHN_ROOM_ID, PLACE_EDGE_ID, checkK105, type MemberId } from "@kitshn/core";
import * as store from "../db/store.ts";
import { makeDefaultShares } from "./default-shares.ts";
import { loadGraph, readingGraph } from "./graph.ts";

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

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

/**
 * Seeds the owners into a store with no member and no card, in one transaction that K-105 checks.
 */
export function seedOwners(storage: Storage, emails: readonly string[], now: number): void {
  if (emails.length === 0) throw new Error("The owner bootstrap needs at least one email");
  const sql = storage.sql;
  storage.transactionSync(() => {
    // The zone cards come from the Worker settings at the start of the object, before any owner; place-edge and the first
    // Screen are built in.
    const holdsCards =
      sql
        .exec(
          `SELECT id FROM cards c WHERE c.id != ? AND NOT EXISTS (
             SELECT 1 FROM card_capabilities z WHERE z.card_id = c.id AND z.capability IN ('zone', 'screen')) LIMIT 1`,
          PLACE_EDGE_ID,
        )
        .toArray().length > 0;
    if (store.holdsMembers(sql) || holdsCards) throw new Error("The owner bootstrap needs an empty store.");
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
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      who: OWNERS_SET_ID,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const k105 = checkK105(loadGraph(sql), now);
    if (!k105.ok) throw new Error(`The owner bootstrap fails K-105: ${k105.reason}`);
    makeDefaultShares(sql, now);
  });
}

/** Whether the pages speak to them as an owner, also where their share asks for their own passkey first. */
export function readsAsOwner(sql: SqlStorage, memberId: MemberId, now: number): boolean {
  const owners = checkK105(readingGraph(sql, loadGraph(sql)), now);
  return owners.ok && owners.owners.includes(memberId);
}
