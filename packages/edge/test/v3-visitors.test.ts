// `access/signed-in`: the visitors of a Site for anyone who signs in. An owner sees and blocks them, and the day has a
// share for each of them. All through the production Worker, with real Access tokens.
import { runInDurableObject } from "cloudflare:test";
import { DEFAULT_VISITOR_LIMITS, KERNEL_SETS, type CardId } from "@kitshn/core/client";
import type { ActiveConfig } from "@kitshn/core/active-site";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCard, putCard } from "../src/v3/db/store.ts";
import { MAX_VISITORS_LIST } from "../src/v3/plugins/site-visitors.ts";
import { ADMISSION_MS } from "../src/v3/shared/site-closed.ts";
import type { SiteData } from "../src/v3/shared/site-data.ts";
import { SiteDO, VIEWER_HEADER } from "../src/v3/site/do.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { object, site, sqlOf } from "./site-files.ts";
import { kernel, made, op, person, setPause, v3Env, wire } from "./worker.ts";
import { until } from "./wait.ts";

beforeEach(() => stubAccessCerts());
afterEach(async () => {
  vi.restoreAllMocks();
  await setPause("off");
});

type Who = string | null;
const [EVE, FRED] = ["Eve@elsewhere.example", "fred@elsewhere.example"] as const;
const rules = { read: "author | control", create: "use", update: "author", delete: "author" } as const;
const ACTIVE: ActiveConfig = {
  state: true,
  kv: true,
  live: true,
  collections: { asks: { rules } },
  queries: { all: { sql: "SELECT id FROM rows WHERE created_by = :me" } },
  uploads: { enabled: true },
  notify: { enabled: true, recipients: [] },
};

/** A Site that anyone who signs in may use. `everyone`: what somebody without a login holds. */
async function open(name: string, active: ActiveConfig = ACTIVE, everyone: "view" | "use" | null = null) {
  const { host, cardId } = await site(name, active);
  await wire(cardId, KERNEL_SETS.signedIn.id, "use");
  if (everyone !== null) await wire(cardId, "everyone", everyone);
  const aud = `aud-${host}`;
  await runInDurableObject(kernel(), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  const call = async (who: Who, path: string, method = "GET", body?: unknown, more: object = {}) =>
    worker.fetch(
      new Request(`https://${host}${path}`, {
        method,
        headers: {
          ...(who === null
            ? {}
            : { cookie: `__Host-kitshn-login-token=${await accessToken(aud, { email: who })}` }),
          origin: `https://${host}`,
          "x-kitshn-requested": "1",
          "content-type": "application/json",
          ...more,
        },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
      v3Env,
    );
  const read = async (who: Who, path: string, method?: string, body?: unknown) =>
    (await (await call(who, path, method, body)).json()) as Record<string, any>;
  const idOf = async (who: Who) => (await read(who, "/_kitshn/me"))["principalId"] as string;
  const add = (who: Who) => call(who, "/_kitshn/data/asks", "POST", { a: 1 });
  const upload = (who: Who) =>
    call(who, "/_kitshn/uploads", "POST", "hello", {
      "content-type": "text/plain",
      "content-length": "5",
      "x-kitshn-filename": "a.txt",
    });
  const live = async (who: Who) => {
    const answer = await call(who, "/_kitshn/live", "GET", undefined, { upgrade: "websocket" });
    if (answer.webSocket === null) return { status: answer.status, closed: () => null, close() {} };
    const socket = answer.webSocket;
    socket.accept();
    let code: number | null = null;
    socket.addEventListener("close", (event) => {
      code = event.code;
    });
    return { status: answer.status, closed: () => code, close: () => socket.close(1000, "done") };
  };
  return { host, cardId, call, read, idOf, add, upload, live };
}
const list = async (cardId: string, email: string | null = null) => op("site.visitors", { cardId }, email);
const block = (cardId: string, visitorId: string, email: string | null = null) =>
  op("site.block_visitor", { cardId, visitorId }, email);
const unblock = (cardId: string, visitorId: string) => op("site.unblock_visitor", { cardId, visitorId });
const history = () =>
  runInDurableObject(kernel(), (_, state) =>
    state.storage.sql
      .exec<{ summary: string }>("SELECT summary FROM changes ORDER BY id DESC LIMIT 2")
      .toArray()
      .map(({ summary }) => summary),
  );
const status = async (answer: Promise<Response>) => {
  const { status, body } = await answer;
  await body?.cancel();
  return status;
};

describe("a blocked visitor", () => {
  it("is refused at the next request on every way into the Site, and the others are not", async () => {
    const to = (await site("block-ways-target")).cardId as CardId;
    const target = { kind: "card", cardId: to, path: "/in" } as const;
    const hooks = { submit: { target, delivery: "queue" } } as const;
    const { cardId, call, read, idOf, add, upload, live } = await open("block-ways", { ...ACTIVE, hooks });
    const eve = await idOf(EVE);
    const row = (await (await add(EVE)).json()) as { id: string };
    const file = (await (await upload(EVE)).json()) as { url: string };
    const ways = (who: Who): Record<string, () => Promise<number>> => ({
      page: () => status(call(who, "/")),
      state: () => status(call(who, "/_kitshn/state")),
      "state write": () => status(call(who, "/_kitshn/state", "PUT", 1)),
      kv: () => status(call(who, "/_kitshn/kv/me/x", "PUT", 1)),
      "kv read": () => status(call(who, "/_kitshn/kv/me/x")),
      rows: () => status(call(who, "/_kitshn/data/asks")),
      "row create": () => status(add(who)),
      "row recovery": () =>
        status(call(who, "/_kitshn/recovery/prepare", "POST", { action: "create", name: "asks" })),
      query: () => status(call(who, "/_kitshn/query/all")),
      upload: () => status(upload(who)),
      download: () => status(call(who, file.url)),
      hook: () => status(call(who, "/_kitshn/hook/submit", "POST", {})),
      notify: () => status(call(who, "/_kitshn/notify", "POST", { title: "x", body: "y" })),
      live: async () => {
        const { status, close } = await live(who);
        close();
        return status;
      },
    });
    const all = async (who: Who) => {
      const seen: Record<string, number> = {};
      for (const [name, run] of Object.entries(ways(who))) seen[name] = await run();
      return seen;
    };
    const before = await all(EVE);
    expect(Object.values(before).filter((each) => each === 403)).toEqual([]);
    expect(before["hook"]).toBe(202);
    // Eve's own row is a way in of its own: the rule of the author.
    expect(await status(call(EVE, `/_kitshn/data/asks/${row.id}`))).toBe(200);

    expect(await block(cardId, eve)).toMatchObject({ ok: true, data: { connectionsClosed: true } });
    expect(await all(EVE)).toEqual(Object.fromEntries(Object.keys(before).map((name) => [name, 403])));
    for (const [method, body] of [
      ["GET", undefined],
      ["PATCH", { a: 2 }],
      ["DELETE", undefined],
    ] as const)
      expect(await status(call(EVE, `/_kitshn/data/asks/${row.id}`, method, body)), method).toBe(403);
    expect(await read(EVE, "/_kitshn/me")).toMatchObject({ principalId: eve, kind: "visitor", level: null });
    // The same as for anybody who may not open it, so nobody reads of a block.
    const answer = await (await call(EVE, "/")).text();
    expect(answer).toBe("This address is private. Sign in with an account that holds it.");

    expect(await all(FRED)).toEqual(before);
    // The row stays. The end of the block gives everything back.
    expect(await unblock(cardId, eve)).toMatchObject({ ok: true });
    const { rows } = await read(EVE, "/_kitshn/data/asks");
    expect(rows.map(({ id }: { id: string }) => id)).toContain(row.id);
    expect(await all(EVE)).toEqual(before);
  });

  it("loses an open live connection at once, and the others keep theirs", async () => {
    const { cardId, idOf, live } = await open("block-live");
    const eve = await idOf(EVE);
    const [hers, phone, his] = [await live(EVE), await live(EVE), await live(FRED)];
    expect(await block(cardId, eve)).toMatchObject({ data: { connectionsClosed: true } });
    await until(() => hers.closed() === 1008 && phone.closed() === 1008);
    expect(his.closed()).toBeNull();
    his.close();
  });

  it("gets no connection that the kernel allowed just before the block and that arrives after it", async () => {
    const { cardId, idOf, live } = await open("block-race");
    const [eve, fred] = [await idOf(EVE), await idOf(FRED)];
    const late = (principalId: string) =>
      object(cardId).fetch("https://site/", {
        headers: {
          upgrade: "websocket",
          [VIEWER_HEADER]: JSON.stringify({ principalId, name: null, level: "use" }),
        },
      });
    await block(cardId, eve);
    expect((await late(eve)).status).toBe(403);
    const other = await late(fred);
    expect(other.status).toBe(101);
    other.webSocket!.accept();
    other.webSocket!.close();
    // The object remembers that only for as long as an old answer counts, and an Unblock ends it at once.
    await unblock(cardId, eve);
    const back = await live(EVE);
    expect(back.status).toBe(101);
    back.close();
    await block(cardId, eve);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + ADMISSION_MS + 1);
    const old = await late(eve);
    expect(old.status).toBe(101);
    old.webSocket!.accept();
    old.webSocket!.close();
  });

  it("holds although the Site did not answer, says so, and a second call closes what is open", async () => {
    const { cardId, idOf, live, add } = await open("block-lost");
    const eve = await idOf(EVE);
    const hers = await live(EVE);
    const lost = vi.spyOn(SiteDO.prototype, "closeVisitor").mockRejectedValue(new Error("restarted"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await block(cardId, eve);
    expect(first).toMatchObject({ ok: true, data: { connectionsClosed: false } });
    expect(await status(add(EVE))).toBe(403);
    expect(logged).toHaveBeenCalled();
    lost.mockRestore();
    expect(await block(cardId, eve)).toMatchObject({ data: { changeId: "0", connectionsClosed: true } });
    await until(() => hers.closed() === 1008);
  });

  it("stays blocked on this Site only", async () => {
    const [one, two] = [await open("block-here"), await open("block-there")];
    await block(one.cardId, await one.idOf(EVE));
    expect(await status(one.add(EVE))).toBe(403);
    expect(await status(two.add(EVE))).toBe(201);
    // Their ID here is no ID there.
    await block(two.cardId, await one.idOf(EVE));
    expect(await status(two.add(EVE))).toBe(201);
  });

  it("holds less than somebody without a login on a public Site, until they sign out", async () => {
    const { cardId, call, idOf, read } = await open("block-public", ACTIVE, "use");
    await block(cardId, await idOf(EVE));
    expect(await status(call(EVE, "/_kitshn/state"))).toBe(403);
    expect(await status(call(EVE, "/_kitshn/state", "PUT", 1))).toBe(403);
    expect(await read(null, "/_kitshn/me")).toMatchObject({ signedIn: false, level: "use" });
  });

  it("is never a Member: their Wires decide, also when their address was blocked before", async () => {
    const { cardId, call, idOf, add } = await open("block-member");
    const eve = await idOf(EVE);
    await block(cardId, eve);
    const member = await person(EVE.toLowerCase());
    expect(await status(add(EVE))).toBe(201);
    expect(await status(call(EVE, "/"))).toBe(404);
    // The ID of a Member is none of a visitor.
    expect(await block(cardId, member)).toMatchObject({ ok: false, error: { code: "invalid" } });
    await made("member.delete", { memberId: member }, "changeId");
    expect(await status(add(EVE))).toBe(403);
    expect(await status(call(EVE, "/"))).toBe(403);
  });
});

describe("who blocks", () => {
  it("needs control of the Site to see or block a visitor", async () => {
    const { cardId, idOf, add } = await open("block-control");
    const eve = await idOf(EVE);
    await add(EVE);
    for (const [email, level] of [
      ["uses-visitors@example.com", "use"],
      ["controls-visitors@example.com", "control"],
    ] as const) {
      await wire(cardId, await person(email), level);
      const may = level === "control";
      expect((await list(cardId, email)).ok, level).toBe(may);
      expect((await block(cardId, eve, email)).ok, level).toBe(may);
      expect(await status(add(EVE)), level).toBe(may ? 403 : 201);
    }
    // A visitor has no way to call an operation at all.
    expect((await list(cardId, EVE)).ok).toBe(false);
  });

  it("finds each block and its end in History, and nothing for a call that changes nothing", async () => {
    const { cardId, idOf } = await open("block-history");
    const eve = await idOf(EVE);
    await block(cardId, eve);
    await block(cardId, eve);
    await unblock(cardId, eve);
    await unblock(cardId, eve);
    expect(await history()).toEqual([
      `site.unblock_visitor ${cardId} ${eve}`,
      `site.block_visitor ${cardId} ${eve}`,
    ]);
    // Whoever controls the Site reads both, and its visitors have an ID there and no address.
    const places = await runInDurableObject(kernel(), (_, { storage }) =>
      storage.sql
        .exec<{ places: string }>("SELECT places FROM changes ORDER BY id DESC LIMIT 2")
        .toArray()
        .map((row) => (JSON.parse(row.places) as string[][]).map(([thing]) => thing)),
    );
    expect(places).toEqual([[`card:${cardId}`], [`card:${cardId}`]]);
    expect(eve).not.toMatch(/@|eve/i);
  });

  it("can block in a Pause, and lets nobody back in then", async () => {
    const { cardId, idOf } = await open("block-pause");
    const [eve, fred] = [await idOf(EVE), await idOf(FRED)];
    await block(cardId, fred);
    await setPause("pause");
    expect((await block(cardId, eve)).ok).toBe(true);
    expect(await unblock(cardId, fred)).toMatchObject({ ok: false, error: { code: "paused" } });
  });

  it("keeps a block through a deletion with Undo, and forgets it with the data of the Site", async () => {
    const { cardId, idOf, add } = await open("block-deleted");
    await block(cardId, await idOf(EVE));
    const changeId = await made("card.delete", { cardId }, "changeId");
    await made("change.undo", { changeId }, "changeId");
    expect(await status(add(EVE))).toBe(403);
    const blocks = () =>
      runInDurableObject(kernel(), (_, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM plugin_kv WHERE plugin_kind = 'site-block' AND scope_key LIKE ? || '/%'",
            cardId,
          )
          .one(),
      );
    expect(await blocks()).toEqual({ n: 1 });
    await made("card.delete", { cardId }, "changeId");
    await runInDurableObject(kernel(), (instance) =>
      (instance as unknown as { purgeDeletedSites(now: number): Promise<string[]> }).purgeDeletedSites(
        Date.now() + 8 * 86_400_000,
      ),
    );
    expect(await blocks()).toEqual({ n: 0 });
  });

  it("finds no visitor to block on a Site that runs on a machine", async () => {
    const { cardId, idOf } = await open("block-machine");
    const eve = await idOf(EVE);
    await runInDurableObject(kernel(), (_, state) => {
      const { sql } = state.storage;
      const { card_id: placeId } = sql
        .exec<{ card_id: string }>(
          "SELECT card_id FROM card_capabilities WHERE capability = 'place' AND card_id != 'place-edge' LIMIT 1",
        )
        .one();
      putCard(sql, { ...getCard(sql, cardId)!, placeId });
    });
    const answer = await block(cardId, eve);
    expect(answer.error?.message).toContain("runs on a machine");
  });
});

describe("the list of visitors", () => {
  it("comes from what the Site stores, the busiest first, with an ID and no address", async () => {
    const { cardId, idOf, add, upload, call } = await open("visitors-list");
    const [eve, fred, gina] = [await idOf(EVE), await idOf(FRED), await idOf("gina@elsewhere.example")];
    const member = "member-visitors@example.com";
    await wire(cardId, await person(member), "use");
    await add(member);
    await add(FRED);
    await add(EVE);
    await add(EVE);
    await upload(EVE);
    // Only a count of today: a value has no row.
    await call("gina@elsewhere.example", "/_kitshn/kv/me/x", "PUT", 1);
    const answer = await list(cardId);
    expect(answer.data).toEqual({
      visitors: [
        { id: eve, rows: 2, files: 1, today: 3 },
        { id: fred, rows: 1, files: 0, today: 1 },
        { id: gina, rows: 0, files: 0, today: 1 },
      ],
      blocked: [],
      more: false,
      today: 5,
    });
    expect(JSON.stringify(answer).toLowerCase()).not.toContain("elsewhere");

    await block(cardId, fred);
    expect((await list(cardId)).data).toMatchObject({
      visitors: [{ id: eve }, { id: gina }],
      blocked: [{ id: fred, rows: 1, at: expect.any(Number) }],
    });
  });

  it("holds one page, and finds a blocked visitor who left nothing", async () => {
    const { cardId, idOf } = await open("visitors-page");
    const eve = await idOf(EVE);
    await sqlOf(cardId, (sql) => {
      // An import can bring any author.
      sql.exec(
        "INSERT INTO rows (collection, id, data_json, created_by, created_at, updated_at) VALUES ('asks', 'old', '{}', 'visitor-desk@example.com', 1, 1)",
      );
      for (let i = 0; i < MAX_VISITORS_LIST + 1; i++)
        for (let row = 0; row <= i; row++)
          sql.exec(
            "INSERT INTO rows (collection, id, data_json, created_by, created_at, updated_at) VALUES ('asks', ?, '{}', ?, 1, 1)",
            `r-${i}-${row}`,
            `visitor-${String(i).padStart(40, "0")}`,
          );
    });
    await block(cardId, eve);
    const { visitors, blocked, more } = (await list(cardId)).data as Record<string, any>;
    expect(visitors).toHaveLength(MAX_VISITORS_LIST);
    expect(JSON.stringify(visitors)).not.toContain("@");
    expect(visitors[0]).toMatchObject({ rows: MAX_VISITORS_LIST + 1 });
    expect(blocked).toMatchObject([{ id: eve, rows: 0, files: 0, today: 0 }]);
    expect(more).toBe(true);
  });

  it("makes no object for a plain Site, which can still block", async () => {
    const { cardId, call, idOf } = await open("visitors-plain");
    const eve = await idOf(EVE);
    await made("site.configure", { cardId, active: {} }, "changeId");
    const asked = vi.spyOn(SiteDO.prototype, "visitors");
    expect(await status(call(EVE, "/"))).toBe(404);
    expect((await block(cardId, eve)).ok).toBe(true);
    expect(await status(call(EVE, "/"))).toBe(403);
    expect((await list(cardId)).data).toMatchObject({ visitors: [], blocked: [{ id: eve, rows: 0 }] });
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("the entries of a collection", () => {
  it("say which of their authors are blocked, only to control and only beside an entry of a visitor", async () => {
    const { cardId, idOf, add } = await open("visitors-rows", {
      ...ACTIVE,
      collections: { asks: { rules: { ...rules, read: "view" } } },
    });
    const [eve, fred] = [await idOf(EVE), await idOf(FRED)];
    const [uses, member] = ["uses-rows@example.com", "member-rows@example.com"];
    await wire(cardId, await person(uses), "view");
    await wire(cardId, await person(member), "control");
    const rows = async (email: string | null = null) =>
      (await op("site.rows_list", { cardId, collection: "asks" }, email)).data as Record<string, any>;
    await add(member);
    expect(await rows()).not.toHaveProperty("blocked");
    await add(EVE);
    await add(FRED);
    expect(await rows()).toMatchObject({ blocked: [] });
    await block(cardId, eve);
    // Blocked, and without an entry here.
    await block(cardId, `visitor-${"0".repeat(40)}`);
    expect((await rows())["rows"].map((row: { createdBy: string }) => row.createdBy)).toContain(fred);
    expect(await rows()).toMatchObject({ blocked: [eve] });
    expect(await rows(member)).toMatchObject({ blocked: [eve] });
    const seen = await rows(uses);
    expect(seen["rows"]).toHaveLength(3);
    expect(seen).not.toHaveProperty("blocked");
  });
});

const PER_DAY = DEFAULT_VISITOR_LIMITS.perDay as number;
const PER_VISITOR = DEFAULT_VISITOR_LIMITS.perVisitorPerDay as number;
describe("the share of the day", () => {
  const counts = (cardId: string) =>
    sqlOf(cardId, (sql) =>
      sql
        .exec<{ day: string; writes: number; people: string }>(
          "SELECT day, writes, people FROM site_receipts_signed_in",
        )
        .one(),
    );
  const today = (cardId: string, writes: number, people: Record<string, number>) =>
    sqlOf(cardId, (sql) => {
      sql.exec("UPDATE site_receipts_signed_in SET writes = ?, people = ?", writes, JSON.stringify(people));
    });

  it("ends for one busy person, and the others and the Members go on", async () => {
    const { cardId, idOf, add, call } = await open("share-day");
    const [eve, fred] = [await idOf(EVE), await idOf(FRED)];
    await add(EVE);
    expect(JSON.parse((await counts(cardId)).people)).toEqual({ [eve]: 1 });
    await today(cardId, PER_VISITOR - 1, { [eve]: PER_VISITOR - 1 });
    expect(await status(add(EVE))).toBe(201);
    const full = await add(EVE);
    expect([full.status, Number(full.headers.get("retry-after")) > 0]).toEqual([429, true]);
    expect(await full.json()).toMatchObject({
      error: { code: "rate-limited", message: expect.stringContaining("visitorLimits.perVisitorPerDay") },
    });
    // On another route too, and a refused write counts for nobody.
    expect(await status(call(EVE, "/_kitshn/state", "PUT", 1))).toBe(429);
    expect(await status(call(EVE, "/_kitshn/state"))).toBe(200);
    expect(await status(add(FRED))).toBe(201);
    const { writes, people } = await counts(cardId);
    expect([writes, JSON.parse(people)]).toEqual([PER_VISITOR + 1, { [eve]: PER_VISITOR, [fred]: 1 }]);
    const member = "member-share@example.com";
    await wire(cardId, await person(member), "use");
    await today(cardId, PER_DAY, { [eve]: PER_VISITOR });
    expect(await status(add(FRED))).toBe(429);
    expect(await status(add(member))).toBe(201);
  });

  it("starts again with the next UTC day", async () => {
    const { cardId, idOf, add } = await open("share-next");
    const eve = await idOf(EVE);
    await add(EVE);
    await today(cardId, PER_VISITOR, { [eve]: PER_VISITOR });
    expect(await status(add(EVE))).toBe(429);
    await sqlOf(cardId, (sql) => sql.exec("UPDATE site_receipts_signed_in SET day = '2020-01-01'").toArray());
    expect(await status(add(EVE))).toBe(201);
    expect(JSON.parse((await counts(cardId)).people)).toEqual({ [eve]: 1 });
  });

  it("costs one written row for each write, as the count of the day did alone", async () => {
    const { cardId, add, idOf } = await open("share-cost");
    await add(EVE);
    await add(FRED);
    const eve = await idOf(EVE);
    const cost = await runInDurableObject(object(cardId), (instance: SiteDO, state) => {
      const { data } = instance as unknown as { data: SiteData };
      const { sql } = state.storage;
      const exec = sql.exec.bind(sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      vi.spyOn(sql, "exec").mockImplementation(((query: string, ...values: SqlStorageValue[]) => {
        const cursor = exec(query, ...values);
        cursors.push(cursor);
        return cursor;
      }) as typeof sql.exec);
      data.visitorDay(eve);
      data.countVisitorWrite(eve);
      return cursors.reduce((rows, cursor) => rows + cursor.rowsWritten, 0);
    });
    expect(cost).toBe(1);
  });

  it("goes on in a database that has only the count of the day", async () => {
    const { cardId, idOf, add } = await open("share-old");
    await add(EVE);
    const eve = await idOf(EVE);
    await runInDurableObject(object(cardId), async (instance: SiteDO, state) => {
      const { sql } = state.storage;
      sql.exec("ALTER TABLE site_receipts_signed_in DROP COLUMN people");
      (instance as unknown as { store: SiteData }).store.reset();
      sql.exec("UPDATE site_receipts_signed_in SET writes = 2");
      expect(await instance.visitorDay(eve)).toEqual({ writes: 2, own: 0 });
    });
    expect(await status(add(EVE))).toBe(201);
    const { writes, people } = await counts(cardId);
    expect([writes, JSON.parse(people)]).toEqual([3, { [eve]: 1 }]);
  });
});
