import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { RECEIPT_TTL, REQUEST_ID } from "@kitshn/core/client";
import { SiteData, type SiteSql } from "./site-data.ts";
import {
  checkRequest,
  commitRequest,
  issueRequest,
  PRUNE_BATCH,
  RECEIPT_ACTOR_LIMIT,
  RECEIPT_LIMIT,
} from "./site-receipts.ts";

const owner = { site: "board", origin: "https://board.example.com", actor: "leaf-a", collection: "tasks" };
const now = 1700000000000;
const intent = { collection: "tasks", action: "create", data: { title: "private text", done: false } };
function setup() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  const sql: SiteSql = {
    all: (text, ...args) => db.prepare(text).all(...args) as never,
    iterate: (text, ...args) => db.prepare(text).iterate(...args) as never,
    transaction(body) {
      db.exec("BEGIN IMMEDIATE");
      try {
        body();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const data = new SiteData(sql, () => []);
  const { id } = issueRequest(sql, owner, now);
  expect(id).toMatch(REQUEST_ID);
  function submit(stop = false) {
    sql.transaction(() => {
      const check = checkRequest(sql, owner, id, now, intent);
      if (check.status !== "new") return;
      const result = data.writeRow({
        collection: "tasks",
        change: { kind: "create", id: null, data: intent.data },
        indexes: [],
        ifMatch: null,
        guard: { caller: { principalId: "a", level: "use" }, read: "view", allow: "use" },
      });
      if (!result.ok || !result.row) throw Error("create failed");
      commitRequest(sql, id, check, {
        kind: "row",
        id: result.row.id,
        collection: "tasks",
        action: "create",
      });
      if (stop) throw Error("interrupted");
    });
  }
  return { data, sql, id, submit };
}

it("commits a single effect, survives a lost reply and does not recreate a deleted row", () => {
  const { sql, id, data, submit } = setup();
  expect(() => submit(true)).toThrow("interrupted");
  expect(data.exportSite()?.rows).toHaveLength(0);
  expect(checkRequest(sql, owner, id, now)).toEqual({ status: "unknown" });
  submit();
  sql.all("UPDATE site_receipt_state SET items=?", RECEIPT_LIMIT);
  const proof = checkRequest(sql, owner, id, now);
  expect(proof).toMatchObject({ status: "committed", result: { id: data.exportSite()?.rows[0]?.id } });
  expect(JSON.stringify(sql.all("SELECT * FROM site_receipts"))).not.toMatch(/private text|leaf-a/);
  submit();
  expect(data.exportSite()?.rows).toHaveLength(1);
  expect(data.importSite({ version: 1, rows: [] })).toBeNull();
  submit();
  expect(data.exportSite()?.rows).toHaveLength(0);
  expect(
    checkRequest(sql, owner, id, now, { ...intent, data: { done: false, title: "private text" } }),
  ).toEqual(proof);
  expect(checkRequest(sql, owner, id, now, { ...intent, ifVersion: 2 })).toEqual({ status: "changed" });
  for (const name of ["site_receipts", "site_receipt_state"])
    expect(data.runQuery("SELECT * FROM " + name, {})).toHaveProperty("problem");
});

it("binds scope, time and Site storage and cannot repeat after expiry", () => {
  const { sql, id, submit } = setup();
  submit();
  for (const change of [{ site: "test" }, { origin: "https://preview.example.com" }, { actor: "leaf-b" }])
    expect(checkRequest(sql, { ...owner, ...change }, id, now, intent)).toEqual({ status: "unknown" });
  expect(checkRequest(setup().sql, owner, id, now, intent)).toEqual({ status: "unknown" });
  for (const time of [now - 1, now + RECEIPT_TTL])
    expect(checkRequest(sql, owner, id, time, intent)).toEqual({ status: "unknown" });
  expect(checkRequest(sql, owner, id, now + RECEIPT_TTL - 1)).toMatchObject({ status: "committed" });
});

it("refuses before dispatch at capacity, then prunes only a bounded batch of expired rows", () => {
  const { sql, id } = setup();
  sql.all(
    `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<?)
    INSERT INTO site_receipts SELECT 'r'||i,'b',?,'{}' FROM s`,
    RECEIPT_LIMIT,
    now + 1,
  );
  sql.all("UPDATE site_receipt_state SET items=?", RECEIPT_LIMIT);
  expect(checkRequest(sql, owner, id, now, intent)).toEqual({ status: "full" });
  expect(checkRequest(sql, owner, id, now + 1, intent)).toMatchObject({ status: "new" });
  expect(sql.all("SELECT items FROM site_receipt_state")).toEqual([{ items: RECEIPT_LIMIT - PRUNE_BATCH }]);
  expect(sql.all("SELECT count(*) n FROM site_receipts")).toEqual([{ n: RECEIPT_LIMIT - PRUNE_BATCH }]);
});

it("refuses only the actor that holds its share of receipts, until its receipts expire", () => {
  const { sql } = setup();
  const commit = (quota: string, at = now) => {
    const { id } = issueRequest(sql, owner, at);
    const check = checkRequest(sql, owner, id, at, intent, quota);
    if (check.status === "new") commitRequest(sql, id, check, { kind: "op" });
    return check.status;
  };
  for (let n = 0; n < RECEIPT_ACTOR_LIMIT; n++) expect(commit("ip:one")).toBe("new");
  expect(commit("ip:one")).toBe("limit");
  expect(commit("ann")).toBe("new");
  // The actor key is keyed with the Site secret, so storage never holds the address.
  expect(JSON.stringify(sql.all("SELECT * FROM site_receipts_actors"))).not.toContain("ip:one");
  // Pruning an expired receipt releases its actor's share.
  const later = now + RECEIPT_TTL;
  for (let n = 0; n < RECEIPT_ACTOR_LIMIT / PRUNE_BATCH + 1; n++) commit("ann", later);
  expect(commit("ip:one", later)).toBe("new");
  expect(sql.all("SELECT count(*) n FROM site_receipts_owners")).toEqual(
    sql.all("SELECT count(*) n FROM site_receipts"),
  );
});
