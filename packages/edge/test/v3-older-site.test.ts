// A Site goes on after an update. Each database here is the one of a Site that an older version left, made by its own
// Worker: a member, a stranger who signed in and somebody without a login wrote there, a hook call was held back, and a
// run was planned for the night. What the kernel holds of a Site is in v3-older-kitshn.test.ts.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RowChange, RuleCaller } from "@kitshn/core/active-site";
import type { SiteDO } from "../src/v3/site/do.ts";
import { testClock } from "./clock.ts";
import { databaseOf, fill, LEAVES, supported, wanted } from "./older-databases.ts";
import { v3Env } from "./worker.ts";

const databases = import.meta.glob<string>("./databases/sites/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});
const fileOf = (name: string) => `./databases/sites/${name}.sql`;
const HOUR = 60 * 60_000;

let stub: DurableObjectStub<SiteDO>;
let clock: ReturnType<typeof testClock>;
const on = <R>(work: (site: SiteDO, sql: SqlStorage) => R | Promise<R>) =>
  runInDurableObject(stub, (site: SiteDO, { storage }) => work(site, storage.sql));
/** The Site starts with this database, an hour after its last change. */
async function open(text: string) {
  stub = v3Env.SITE_DO!.getByName(crypto.randomUUID()) as unknown as DurableObjectStub<SiteDO>;
  await runInDurableObject(stub, async (_, { storage }) => {
    await storage.deleteAll();
    storage.transactionSync(() => fill(storage.sql, text));
  });
  const last = await on(
    (_, sql) => sql.exec<{ at: number }>("SELECT max(updated_at) AS at FROM rows").one().at,
  );
  clock = testClock(() => last + HOUR);
  await evictDurableObject(stub);
}
const caller = (principalId: string | null): RuleCaller => ({ level: "view", principalId });
const change = (site: SiteDO, by: string | null, what: RowChange) =>
  site.writeRow(
    {
      collection: "notes",
      change: what,
      ifMatch: null,
      guard: { caller: caller(by), allow: what.kind === "create" ? "view" : "author", read: "view" },
      indexes: ["at"],
    },
    "site",
    null,
  );
/** The row that `by <name>` wrote, and who that was. */
const rowBy = (sql: SqlStorage, name: string) =>
  sql
    .exec<{ id: string; who: string | null }>(
      "SELECT id, created_by AS who FROM rows WHERE json_extract(data_json, '$.text') = ?",
      `by ${name}`,
    )
    .one();

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe.each(Object.entries(databases))("a Site after an update of %s", (_, text) => {
  beforeEach(() => open(text));

  it("keeps what each visitor left for that visitor alone", () =>
    on(async (site, sql) => {
      const [mine, member] = [rowBy(sql, "stranger"), rowBy(sql, "member")];
      expect(rowBy(sql, "nobody").who).toBeNull();
      const patch = { kind: "patch", id: mine.id, patch: { text: "again" } } as const;
      for (const other of [member.who, null])
        expect(await change(site, other, patch)).toEqual({ ok: false, reason: "refused" });
      expect(await change(site, mine.who, patch)).toMatchObject({
        ok: true,
        row: { data: { text: "again" } },
      });
      expect(await change(site, mine.who, { kind: "create", id: "new", data: { at: 9 } })).toMatchObject({
        ok: true,
      });
      expect(await change(site, member.who, { kind: "delete", id: member.id })).toMatchObject({ ok: true });
      for (const { who } of [mine, member])
        expect(await site.read(`p:${who}`, "theme")).toMatchObject({ value: "dark" });
      expect(await site.read("shared", "state")).toMatchObject({ value: { open: true } });
      const file = sql.exec<{ id: string }>("SELECT id FROM uploads").one().id;
      expect(await site.uploadStats()).toEqual({ count: 1, totalBytes: 5 });
      expect(await site.deleteUpload(file, "author", caller(member.who))).toMatchObject({ ok: false });
      expect(await site.deleteUpload(file, "author", caller(mine.who))).toMatchObject({ ok: true });
    }));

  it("sends what waited, each once, and runs what was planned", () =>
    on(async (site, sql) => {
      // A new row or file that kitshn has not heard of yet.
      const untold = () => sql.exec<{ n: number }>("SELECT count(*) AS n FROM site_outbox").one().n;
      const before = untold();
      expect(before).toBeGreaterThan(0);
      const sent: string[] = [];
      const told: unknown[] = [];
      const to = (hook: string) => ({
        ok: true,
        dispatch: { url: `https://app.example.com/${hook}`, method: "POST", headers: {} },
        targetCard: null,
        targetPlace: null,
      });
      Object.assign(site, {
        resolver: () => ({
          siteMayAct: async () => true,
          resolveHook: async (_: string, hook: string) => to(hook),
          resolveCron: async () => ({
            schedule: "30 3 * * *",
            hook: "night",
            body: "{}",
            envelope: "kitshn",
          }),
          publishSiteSubmission: async (event: unknown) => (told.push(event), "ack"),
        }),
        fetcher: () => async (url: string, init: { readonly body: string }) => {
          sent.push(`${new URL(url).pathname} ${init.body}`);
          return new Response("ok");
        },
      });
      clock.passes(24 * HOUR);
      for (let run = 0; run < 3; run++) await site.alarm();
      expect(sent.toSorted()).toEqual(["/night {}", '/tell {"say":"held back"}']);
      expect(await site.deliveries({ limit: 10 })).toMatchObject([{ hook: "tell", status: "delivered" }]);
      expect([told.length, untold()]).toEqual([before, 0]);
    }));
});

it.skipIf(LEAVES)("holds a Site of each of the last three supported versions, and of December", () => {
  // pnpm --filter @kitshn/edge run older-database <version>
  expect(Object.keys(databases).toSorted()).toEqual(wanted("sites"));
});

it.runIf(LEAVES)("leaves its database, for the tests of later versions", async () => {
  await open(supported.map((name) => databases[fileOf(name)]).find((text) => text !== undefined)!);
  await on((site) =>
    change(site, null, { kind: "create", id: `v${LEAVES}`, data: { text: `by ${LEAVES}`, at: 2 } }),
  );
  await expect(await on((_, sql) => databaseOf(sql, "The database of a Site"))).toMatchFileSnapshot(
    fileOf(LEAVES),
  );
});
