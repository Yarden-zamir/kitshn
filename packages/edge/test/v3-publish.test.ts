// Issue #672: an agent that may only ask publishes a page. One approval covers the page, its address, its files and
// who can open it. A day approval covers new versions for the same people, and ends with Revoke and Lockdown.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID, PLACE_EDGE_ID, dropManifest, type SiteDrop } from "@kitshn/core";
import { ADDRESS_IN_USE } from "@kitshn/core/publish";
import { describe, expect, it } from "vitest";
import { getCard, putCard, putMember, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { resolveContent } from "../src/v3/kernel/content.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import type { UsageSummary } from "@kitshn/core/usage";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";

const testEnv = env as unknown as TestEnv;
type Identity = { verifier: string; externalId: string };
const ana = { verifier: "person", externalId: "ana@example.com" };
const cleo = { verifier: "person", externalId: "cleo@example.com" };
const agent = { verifier: "token", externalId: "thread-1" };
const second = { verifier: "token", externalId: "thread-2" };
const HOST = "report.example.com";

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});
const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

async function op(object: string, who: Identity, name: string, input: unknown, body?: string) {
  const response = await worker.fetch(
    new Request("https://kit.example.com/op/" + name, {
      method: "POST",
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
        ...(body === undefined ? {} : { "x-kitshn-input": JSON.stringify(input) }),
      },
      body: body ?? JSON.stringify(input),
    }),
    testEnv,
  );
  return (await response.json()) as {
    ok: boolean;
    // oxlint-disable-next-line typescript/no-explicit-any
    data?: any;
    askId?: string;
    error?: { code: string; message: string };
  };
}

/** ana owns kitshn. The two agents may ask ana for anything in the Room Team, and hold nothing on the domain. */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
    for (const [id, name, login] of [
      ["ana", "Ana", ana],
      ["cleo", "Cleo", cleo],
      ["agent", "Agent", agent],
      ["second", "Second", second],
    ] as const)
      putMember(sql, { id, kind: "leaf", ...login, body: { name } });
    putWire(sql, wire("owner", {}));
    for (const who of ["agent", "second"])
      putWire(sql, wire("ask-" + who, { targetId: "team", who, asks: "ana" }));
    syncZoneCards(sql, ["example.com"]);
  });
  await runInDurableObject(stub(object), (instance) => {
    instance.offlineZones = true;
  });
  return object;
}

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
const filesOf = (files: Record<string, string>) =>
  Promise.all(
    Object.entries(files)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(async ([path, text]) => ({ path, contentType: "text/html", sha256: await sha256(text) })),
  );
async function draft(files: Record<string, string>, hostname: string | null = HOST) {
  const siteDrop: SiteDrop = {
    requestId: crypto.randomUUID(),
    source: "folder",
    hostname,
    files: await filesOf(files),
  };
  const workload = { driver: "site", hostname: null, name: "report" };
  return { name: "report", roomId: "team", placeId: null, capabilities: { workload }, siteDrop };
}
const approve = async (object: string, askId: string | undefined, duration = "once") =>
  op(object, ana, "ask.answer", { askId, answer: "approve", duration, targetScope: "card", opScope: "op" });
const effects = async (object: string, askId: string | undefined) =>
  (await op(object, ana, "ask.read", { askId })).data.effects as string[];

async function send(
  object: string,
  who: Identity,
  cardId: string,
  staged: unknown,
  files: Record<string, string>,
  manifest: object,
) {
  const ref = { cardId, revision: (staged as { revision: string }).revision };
  for (const [path, text] of Object.entries(files))
    expect(await op(object, who, "release.upload", { ...ref, path }, text)).toMatchObject({ ok: true });
  return op(object, who, "release.activate", { ...ref, manifest });
}
/** The first version, with one approval. */
async function first(
  object: string,
  duration = "once",
  files: Record<string, string> = { "index.html": "one" },
) {
  const input = await draft(files);
  const { askId } = await op(object, agent, "card.create", input);
  expect(await approve(object, askId, duration)).toMatchObject({ ok: true });
  const { cardId } = (await op(object, agent, "card.create", input)).data;
  const manifest = dropManifest(input.siteDrop);
  const staged = await op(object, agent, "release.deploy", {
    cardId,
    requestId: input.siteDrop.requestId,
    manifest,
  });
  expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
  const live = await send(object, agent, cardId, staged.data, files, manifest);
  expect(live).toMatchObject({ ok: true, data: { page: { version: 1 } } });
  return { cardId: cardId as string, askId, input, live: live.data };
}
/** Asks for a new version, with the addresses that the page has. */
async function next(object: string, who: Identity, cardId: string, files: Record<string, string>) {
  const manifest = { key: "site", move: false, files: await filesOf(files) };
  const input = { cardId, requestId: crypto.randomUUID(), manifest };
  const deploy = () => op(object, who, "release.deploy", input);
  const reply = await deploy();
  const finish = async (staged = reply.data) => send(object, who, cardId, staged, files, manifest);
  return { reply, deploy, finish };
}

describe("the approval of a page", () => {
  it("covers the page, its address, its files and who can open it with one request", async () => {
    const object = await seed();
    const input = await draft({ "index.html": "one", "style.css": "blue" });
    const { askId } = await op(object, agent, "card.create", input);
    expect((await op(object, agent, "card.create", input)).askId).toBe(askId);
    const ask = (await op(object, ana, "ask.read", { askId })).data;
    expect(ask.text).toBe("publish the page report at https://report.example.com");
    expect(ask.effects).toEqual([
      "New page report in Team.",
      "Address: https://report.example.com",
      "Who can open it: Ana.",
      expect.stringMatching(/^2 files: index\.html, style\.css\. Digest [0-9a-f]{16}\.$/),
    ]);
    // The caller learns what it asked for, never who holds access.
    expect((await op(object, agent, "ask.read", { askId })).data.effects).toEqual([]);
    expect(await approve(object, askId)).toMatchObject({ ok: true });
    const { cardId } = (await op(object, agent, "card.create", input)).data;
    // A lost reply changes nothing.
    await evictDurableObject(stub(object));
    expect((await op(object, agent, "card.create", input)).data.cardId).toBe(cardId);
    const deploy = { cardId, requestId: input.siteDrop.requestId, manifest: dropManifest(input.siteDrop) };
    const other = await filesOf({ "index.html": "two" });
    expect(
      (
        await op(object, agent, "release.deploy", {
          ...deploy,
          manifest: { ...deploy.manifest, files: other },
        })
      ).ok,
    ).toBe(false);
    const staged = await op(object, agent, "release.deploy", deploy);
    expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
    expect((await op(object, agent, "release.deploy", deploy)).data).toEqual(staged.data);
    const files = { "index.html": "one", "style.css": "blue" };
    const live = await send(object, agent, cardId, staged.data, files, deploy.manifest);
    expect(live.data.page).toEqual({
      name: "report",
      room: "Team",
      address: "https://report.example.com",
      version: 1,
      viewers: { everyone: false, people: 1 },
    });
    expect((await op(object, agent, "release.deploy", deploy)).data.page.version).toBe(1);
    const wires = await inDb(object, (sql) => sql.exec("SELECT id FROM wires").toArray().length);
    expect(wires).toBe(3);
  });

  it("needs no request from a caller that controls the Room", async () => {
    const object = await seed();
    const input = await draft({ "index.html": "one" });
    expect(await op(object, ana, "card.create", input)).toMatchObject({ ok: true });
  });

  it("gives two agents two pages, and keeps the address for the first", async () => {
    const object = await seed();
    const mine = await op(object, agent, "card.create", await draft({ "index.html": "one" }));
    expect(mine.askId).toEqual(expect.any(String));
    const theirs = await op(object, second, "card.create", await draft({ "index.html": "two" }));
    expect(theirs.error?.message).toBe(ADDRESS_IN_USE);
    const renamed = await op(
      object,
      second,
      "card.create",
      await draft({ "index.html": "two" }, "report-2.example.com"),
    );
    expect(renamed.askId).toEqual(expect.any(String));
    // A declined request frees its address.
    await op(object, ana, "ask.answer", { askId: mine.askId, answer: "deny" });
    expect((await op(object, second, "card.create", await draft({ "index.html": "two" }))).askId).toEqual(
      expect.any(String),
    );
  });

  it("frees the address with a page that somebody deletes before it is live", async () => {
    const object = await seed();
    const { data } = await op(object, ana, "card.create", await draft({ "index.html": "one" }));
    const again = async () => op(object, ana, "card.create", await draft({ "index.html": "two" }));
    expect((await again()).error?.message).toBe(ADDRESS_IN_USE);
    expect(await op(object, ana, "card.delete", { cardId: data.cardId })).toMatchObject({ ok: true });
    expect(await again()).toMatchObject({ ok: true });
  });

  it("asks again for each new version unless the approver allowed them for a day", async () => {
    const object = await seed();
    const { cardId } = await first(object);
    const update = await next(object, agent, cardId, { "index.html": "two" });
    expect(update.reply).toMatchObject({ ok: false, askId: expect.any(String) });
    expect((await op(object, ana, "ask.read", { askId: update.reply.askId })).data).toMatchObject({
      text: "publish new files to the page report at https://report.example.com",
      effects: expect.arrayContaining(["New files for the page report in Team.", "Who can open it: Ana."]),
    });
    expect((await approve(object, update.reply.askId, "1h")).error?.message).toContain("24h");
    expect(await approve(object, update.reply.askId, "24h")).toMatchObject({
      ok: true,
      data: { grants: { active: [], details: [expect.stringContaining("New versions")] } },
    });
    const live = await update.finish((await update.deploy()).data);
    expect(live.data.page.version).toBe(2);
    const third = await next(object, agent, cardId, { "index.html": "three" });
    expect(third.reply).toMatchObject({ ok: true, data: { state: "staging" } });
    expect((await third.finish()).data.page.version).toBe(3);
  });

  it("covers the first version and later ones with one day approval, for this page and publisher only", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const update = await next(object, agent, cardId, { "index.html": "two" });
    expect((await update.finish()).data.page.version).toBe(2);
    expect((await next(object, second, cardId, { "index.html": "mine" })).reply.askId).toBeDefined();
    const page = await draft({ "index.html": "one" }, "other.example.com");
    expect((await op(object, agent, "card.create", page)).askId).toBeDefined();
    await inDb(object, (sql) =>
      sql.exec(
        "UPDATE asks SET spec=json_set(spec,'$.answer.until',1) WHERE json_extract(spec,'$.answer.until')>0",
      ),
    );
    expect((await next(object, agent, cardId, { "index.html": "late" })).reply.askId).toBeDefined();
  });

  it.each(["revoke", "lockdown"])("ends the day approval with %s", async (how) => {
    const object = await seed();
    const { cardId, askId } = await first(object, "24h");
    const update = await next(object, agent, cardId, { "index.html": "two" });
    expect(update.reply.ok).toBe(true);
    if (how === "revoke")
      expect(await op(object, ana, "ask.answer", { askId, answer: "revoke" })).toMatchObject({
        ok: true,
        data: { grants: { revoked: true, details: [] } },
      });
    else {
      expect((await op(object, ana, "pause.set", { paused: true, lockdown: true })).ok).toBe(true);
      expect((await op(object, ana, "pause.set", { paused: false })).ok).toBe(true);
    }
    // The staged version stops too, and the live one stays.
    const ref = { cardId, revision: update.reply.data.revision, path: "index.html" };
    expect((await op(object, agent, "release.upload", ref, "two")).ok).toBe(false);
    const again = await next(object, agent, cardId, { "index.html": "two" });
    expect(again.reply).toMatchObject({ ok: false, askId: expect.any(String) });
    const live = await inDb(object, (sql) =>
      sql.exec("SELECT json_extract(plan,'$.version') AS v FROM site_releases WHERE current=1").one(),
    );
    expect(live).toEqual({ v: 1 });
  });

  it.each(["room", "card"] as const)(
    "asks again and names the person who got access to the %s",
    async (kind) => {
      const object = await seed();
      const { cardId } = await first(object, "24h");
      await inDb(object, (sql) => {
        const targetId = kind === "room" ? "team" : cardId;
        putWire(sql, wire("new", { targetKind: kind, targetId, who: "cleo", level: "view" }));
      });
      const { reply } = await next(object, agent, cardId, { "index.html": "two" });
      expect(reply).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(await effects(object, reply.askId)).toEqual(
        expect.arrayContaining([
          "Who can open it: Ana, Cleo.",
          "New since the live version was approved: Cleo.",
        ]),
      );
      // Someone who only may ask cannot open the page, so nothing changes for the approver.
      await approve(object, reply.askId, "24h");
      const member = (id: string, name: string, more: Partial<Wire>) =>
        inDb(object, (sql) => {
          const externalId = id + "@example.com";
          putMember(sql, { id, kind: "leaf", verifier: "person", externalId, body: { name } });
          putWire(sql, wire(id, { targetId: "team", who: id, level: "view", ...more }));
        });
      await member("dan", "Dan", { asks: "ana" });
      const third = await next(object, agent, cardId, { "index.html": "three" });
      expect(third.reply.ok).toBe(true);
      expect((await third.finish()).ok).toBe(true);
      // The live version went out under an approval that already named Cleo.
      await member("eve", "Eve", {});
      const fourth = await next(object, agent, cardId, { "index.html": "four" });
      expect(await effects(object, fourth.reply.askId)).toEqual(
        expect.arrayContaining(["New since the live version was approved: Eve."]),
      );
    },
  );

  it("never changes the addresses of a page", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const deploy = async (hostnames?: string[]) => {
      const files = await filesOf({ "index.html": crypto.randomUUID() });
      const manifest = { key: "site", move: false, files, ...(hostnames ? { hostnames } : {}) };
      return op(object, agent, "release.deploy", { cardId, requestId: crypto.randomUUID(), manifest });
    };
    expect((await deploy([HOST])).ok).toBe(true);
    await inDb(object, (sql) => {
      const page = getCard(sql, cardId)!;
      const { workload } = page.capabilities;
      const config = { ...workload!.config, hostnames: [HOST, "prod.example.com"] };
      putCard(sql, { ...page, capabilities: { workload: { ...workload!, version: 9, config } } });
    });
    // Without a request, each of these would take an address away or add one.
    for (const hostnames of [[HOST], [], [HOST, "prod.example.com", "new.example.com"]])
      expect((await deploy(hostnames)).error).toMatchObject({
        code: "refused",
        message: expect.stringContaining("keep the addresses"),
      });
    const { askId } = await deploy();
    expect(await effects(object, askId)).toContain(
      "Address: https://prod.example.com, https://report.example.com",
    );
  });

  it("ends when the approver's Member belongs to another person", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const staged = await next(object, agent, cardId, { "index.html": "two" });
    expect(staged.reply.ok).toBe(true);
    await inDb(object, (sql) =>
      sql.exec("UPDATE members SET external_id='successor@example.com' WHERE id='ana'"),
    );
    // Only the login changed, and the successor could open the page all along as this Member.
    await inDb(object, (sql) =>
      sql.exec(
        `UPDATE asks SET spec=json_set(spec,'$.publish.viewers',json('["person:successor@example.com"]'))`,
      ),
    );
    const ref = { cardId, revision: staged.reply.data.revision, path: "index.html" };
    expect((await op(object, agent, "release.upload", ref, "two")).ok).toBe(false);
    expect((await next(object, agent, cardId, { "index.html": "three" })).reply.askId).toBeDefined();
  });

  it("keeps the day approval in another Room where nobody new can open the page", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const move = async (roomId: string, viewer?: string) => {
      await inDb(object, (sql) => {
        putRoom(sql, { id: roomId, parentRoomId: null, name: roomId });
        putWire(sql, wire("ask-" + roomId, { targetId: roomId, who: "agent", asks: "ana" }));
        if (viewer) putWire(sql, wire("see-" + roomId, { targetId: roomId, who: viewer, level: "view" }));
      });
      expect(await op(object, ana, "card.move", { cardId, toRoomId: roomId })).toMatchObject({ ok: true });
    };
    await move("quiet");
    const update = await next(object, agent, cardId, { "index.html": "two" });
    expect(update.reply.ok).toBe(true);
    expect((await update.finish()).data.page).toMatchObject({ version: 2, room: "quiet" });
    await move("busy", "cleo");
    expect((await next(object, agent, cardId, { "index.html": "three" })).reply.askId).toBeDefined();
  });

  it("stops an upload once somebody new can open the page", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const update = await next(object, agent, cardId, { "index.html": "two" });
    await inDb(object, (sql) =>
      putWire(sql, wire("open", { targetKind: "card", targetId: cardId, who: "everyone", level: "view" })),
    );
    const ref = { cardId, revision: update.reply.data.revision, path: "index.html" };
    expect((await op(object, agent, "release.upload", ref, "two")).ok).toBe(false);
  });
});

describe("the versions of a page", () => {
  const content = (object: string, pathname: string) =>
    inDb(object, (sql) =>
      resolveContent(sql, { kind: "host", hostname: HOST, pathname } as never, {
        login: null,
        now: Date.now(),
      }),
    );
  it("serves the one file at every path and moves an old file card at its address", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("old", {
          roomId: "team",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site", hostname: HOST, file: "report.pdf" } },
        }),
      );
      putWire(sql, wire("open", { targetKind: "card", targetId: "old", who: "everyone", level: "view" }));
    });
    const update = await next(object, ana, "old", { "report.pdf": "new" });
    expect((await update.finish()).data.page).toMatchObject({
      address: "https://" + HOST,
      version: 1,
      viewers: { everyone: true, people: 1 },
    });
    const workload = await inDb(object, (sql) => getCard(sql, "old")?.capabilities.workload?.config);
    expect(workload).toMatchObject({ hostname: HOST, hostnames: [HOST] });
    expect(workload).not.toHaveProperty("file");
    for (const path of ["/", "/report.pdf"])
      expect(await content(object, path)).toMatchObject({
        kind: "objects",
        keys: [expect.stringMatching(/^site-releases\/old\/.*\/report\.pdf$/)],
      });
  });

  it.each([
    ["page", null, "https://pages.example.com/friendly"],
    ["file", "report.pdf", "https://files.example.com/friendly/report.pdf"],
  ])("names the library address that a %s of kitshn 2 keeps", async (kind, fileName, address) => {
    const object = await seed();
    const id = "abcdefghjkmnpqrstuvw";
    await inDb(object, (sql) => {
      sql.exec(
        "CREATE TABLE library (id TEXT PRIMARY KEY, kind TEXT, file_name TEXT, size INTEGER, content_type TEXT, current_slot INTEGER, previous_size INTEGER, previous_type TEXT)",
      );
      sql.exec("CREATE TABLE library_addresses (kind TEXT, name TEXT, item_id TEXT)");
      sql.exec("INSERT INTO library VALUES (?,?,?,1,'text/html',0,NULL,NULL)", id, kind, fileName);
      sql.exec("INSERT INTO library_addresses VALUES (?,'friendly',?)", kind, id);
      const workload = { driver: "site", ...(fileName ? { file: fileName } : {}) };
      putCard(sql, card(id, { roomId: "team", placeId: PLACE_EDGE_ID, capabilities: { workload } }));
    });
    const update = await next(object, agent, id, { "index.html": "one" });
    const ask = (await op(object, ana, "ask.read", { askId: update.reply.askId })).data;
    expect(ask.text).toContain(` at ${address}`);
    expect(ask.effects).toContain("Address: " + address);
    await approve(object, update.reply.askId, "24h");
    const live = await update.finish((await update.deploy()).data);
    expect(live.data.page).toMatchObject({ address, version: 1 });
    expect((await next(object, agent, id, { "index.html": "two" })).reply.ok).toBe(true);
    // Another library address is another approval.
    await inDb(object, (sql) => sql.exec("INSERT INTO library_addresses VALUES (?,'renamed',?)", kind, id));
    expect((await next(object, agent, id, { "index.html": "three" })).reply.askId).toBeDefined();
  });

  // The free plan reads 5 million rows and writes 100,000 rows a day.
  it("publishes 100 files without reading the Asks of other calls", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    await inDb(object, (sql) =>
      sql.exec(
        `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<3000)
         INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
         SELECT 'old'||i, caller, shape, target, json_remove(spec,'$.publish'), args_hash||i, approver, 'approved', i, i
         FROM seq, asks WHERE json_extract(spec,'$.publish.cardId')=?`,
        cardId,
      ),
    );
    const files = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${100 + i}.html`, "x" + i]));
    const cost = async () => {
      const response = await worker.fetch(
        new Request("https://kit.example.com/api/usage", {
          headers: {
            [TEST_OBJECT_HEADER]: object,
            [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...ana }),
          },
        }),
        testEnv,
      );
      const { ops } = (await response.json()) as UsageSummary;
      return Object.fromEntries(
        ops.map(({ id, hits, rowsRead, rowsWritten }) => [id, { hits, rowsRead, rowsWritten }]),
      );
    };
    const before = await cost();
    await op(object, agent, "release.inspect", { cardId, requestId: "unknown" });
    const update = await next(object, agent, cardId, files);
    expect(update.reply.ok).toBe(true);
    expect((await update.finish()).data.page.version).toBe(2);
    const after = await cost();
    const spent = { hits: 0, rowsRead: 0, rowsWritten: 0 };
    for (const id of ["release.inspect", "release.deploy", "release.upload", "release.activate"]) {
      for (const key of ["hits", "rowsRead", "rowsWritten"] as const)
        spent[key] += after[id]![key] - (before[id]?.[key] ?? 0);
    }
    expect(spent.hits).toBe(103);
    // Measured: 814 rows read and 14 written, 7 of them read for each file.
    expect(spent.rowsRead).toBeLessThanOrEqual(850);
    expect(spent.rowsWritten).toBeLessThanOrEqual(15);
  });
});
