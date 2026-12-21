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
import { KEEP_VERSIONS } from "../src/v3/kernel/release-store.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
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
    // Another address is another approval.
    const manifest = { key: "site", move: false, files: await filesOf({ "index.html": "x" }) };
    const moved = { cardId, requestId: "moved", manifest: { ...manifest, hostnames: ["new.example.com"] } };
    expect((await op(object, agent, "release.deploy", moved)).askId).toBeDefined();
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
          "Not at the last approval: Cleo. They can open it now.",
        ]),
      );
      // Someone who only may ask cannot open the page, so nothing changes for the approver.
      await approve(object, reply.askId, "24h");
      await inDb(object, (sql) => {
        putMember(sql, {
          id: "dan",
          kind: "leaf",
          verifier: "person",
          externalId: "dan@example.com",
          body: { name: "Dan" },
        });
        putWire(sql, wire("dan", { targetId: "team", who: "dan", level: "view", asks: "ana" }));
      });
      expect((await next(object, agent, cardId, { "index.html": "three" })).reply.ok).toBe(true);
    },
  );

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
      viewers: { everyone: true, names: ["Ana"] },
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

  it("keeps the last 10 and removes the bytes of older ones", async () => {
    const object = await seed();
    const input = await draft({ "index.html": "v0" }, null);
    const { cardId } = (await op(object, ana, "card.create", input)).data;
    const manifest = dropManifest(input.siteDrop);
    const requestId = input.siteDrop.requestId;
    const { data } = await op(object, ana, "release.deploy", { cardId, requestId, manifest });
    await send(object, ana, cardId, data, { "index.html": "v0" }, manifest);
    // Never went live, so it goes with the next version.
    await next(object, ana, cardId, { "index.html": "draft" });
    let version = 0;
    for (let i = 1; i <= KEEP_VERSIONS + 1; i++)
      version = (await (await next(object, ana, cardId, { "index.html": "v" + i })).finish()).data.page
        .version;
    expect(version).toBe(KEEP_VERSIONS + 2);
    const kept = await inDb(object, (sql) =>
      sql
        .exec<{ v: number | null }>(
          "SELECT json_extract(plan,'$.version') AS v FROM site_releases WHERE card_id=? ORDER BY revision",
          cardId,
        )
        .toArray()
        .map((row) => row.v),
    );
    expect(kept).toEqual(Array.from({ length: KEEP_VERSIONS }, (_, i) => i + 3));
    const bucket = (env as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET;
    const { objects } = await bucket.list({ prefix: `site-releases/${cardId}/` });
    expect(objects).toHaveLength(KEEP_VERSIONS);
  });
});
