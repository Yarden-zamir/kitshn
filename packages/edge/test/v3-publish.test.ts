// Issue #672: an agent that may only ask publishes a page. One approval covers the page, its address, its files and
// who can open it. A day approval covers new versions for the same people, and ends with Revoke and Lockdown.
import "./old-approvals.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PLACE_EDGE_ID, dropManifest, type CardId, type SiteDrop } from "@kitshn/core";
import { ADDRESS_IN_USE, RELEASE_CHANGED, VERSION_REPLACED } from "@kitshn/core/publish";
import { describe, expect, it, vi } from "vitest";
import { pruneAsks } from "../src/v3/kernel/ask-prune.ts";
import {
  deleteCard,
  getAsk,
  getCard,
  pendingCapabilitySync,
  putCard,
  putCfObject,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { card } from "../src/v3/db/testkit.ts";
import { SIGNED_OUT_KEY, resolveContent } from "../src/v3/kernel/content.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import {
  PRUNE_KIND,
  isEmptySite,
  observeSiteRoutes,
  pendingSiteRoutes,
  pruneAt,
  revisionPrefix,
  startEnds,
} from "../src/v3/kernel/release-store.ts";
import { appKey, type Plan } from "../src/v3/reconcile/plan.ts";
import type { ContentLogin } from "../src/v3/plugins/cf-access.ts";
import { nextPrune, pruneSites } from "../src/v3/kernel/site-prune.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import type { UsageSummary } from "@kitshn/core/usage";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";

type Identity = { verifier: string; externalId: string };
const ana = { verifier: "person", externalId: "ana@example.com" };
const cleo = { verifier: "person", externalId: "cleo@example.com" };
const bob = { verifier: "person", externalId: "bob@example.com" };
const agent = { verifier: "token", externalId: "thread-1" };
const second = { verifier: "token", externalId: "thread-2" };
const HOST = "report.example.com";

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

const ref = (cardId: string, staged: { readonly revision: string }) => ({
  cardId,
  revision: staged.revision,
});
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
  who: Identity = agent,
) {
  const input = await draft(files);
  const { askId } = await op(object, who, "card.create", input);
  expect(await approve(object, askId, duration)).toMatchObject({ ok: true });
  const { cardId } = (await op(object, who, "card.create", input)).data;
  const manifest = dropManifest(input.siteDrop);
  const staged = await op(object, who, "release.deploy", {
    cardId,
    requestId: input.siteDrop.requestId,
    manifest,
  });
  expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
  const live = await send(object, who, cardId, staged.data, files, manifest);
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
      "Publishes 2 files.",
      "Files: index.html, style.css",
      expect.stringMatching(/^Checksum of the files: [0-9a-f]{16}$/),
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
    const wires = await inDb(
      object,
      (sql) => sql.exec("SELECT id FROM wires WHERE who NOT GLOB 'view:*'").toArray().length,
    );
    expect(wires).toBe(3);
  });

  it("counts the files on the first screen, and names up to 100 of them in Details", async () => {
    const object = await seed();
    const names = Array.from({ length: 101 }, (_, i) => `f${100 + i}.txt`);
    const { askId } = await op(
      object,
      agent,
      "card.create",
      await draft(Object.fromEntries(names.map((name) => [name, "x"]))),
    );
    const lines = (await op(object, ana, "ask.read", { askId })).data.decision.lines as {
      kind: string;
      text: string;
    }[];
    expect(lines).toContainEqual(expect.objectContaining({ kind: "decides", text: "Publishes 101 files." }));
    const files = lines.find(({ text }) => text.startsWith("Files: "))!;
    expect(files.kind).toBe("detail");
    expect(files.text).toContain("f199.txt and 1 more");
    expect(files.text).not.toContain("f200.txt");
  });

  it("tells a publisher that everyone can open a Room, also through a group", async () => {
    const object = await seed();
    const team = async () => (await op(object, agent, "state.read", {})).data.rooms[0];
    expect(await team()).toMatchObject({ id: "team", publicView: false });
    await inDb(object, (sql) => {
      putMember(sql, { id: "readers", kind: "set", body: { name: "Readers" } });
      sql.exec("INSERT INTO member_edges(set_id,member_id) VALUES('readers','everyone')");
      putWire(sql, wire("open", { targetId: "team", who: "readers", level: "view" }));
    });
    const room = await team();
    expect(room.publicView).toBe(true);
    // The Wires that it sees name only the group.
    expect(room.wires.map(({ who }: { who: string }) => who)).toEqual(["agent", "readers"]);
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

  it("names who can open a live page since its approval, also when that is older than History", async () => {
    const object = await seed();
    const { cardId, askId } = await first(object, "once");
    await inDb(object, (sql) => {
      sql.exec("UPDATE site_releases SET state='confirmed' WHERE current=1");
      sql.exec("DELETE FROM changes");
      pruneAsks(sql, Date.now() + 400 * 86_400_000);
      expect(getAsk(sql, askId!)).not.toBeNull();
      putWire(sql, wire("new", { targetKind: "card", targetId: cardId, who: "cleo", level: "view" }));
    });
    const { reply } = await next(object, agent, cardId, { "index.html": "two" });
    expect(await effects(object, reply.askId)).toEqual(
      expect.arrayContaining(["New since the live version was approved: Cleo."]),
    );
  });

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

  it("goes on with an upload when somebody new can open the page, and asks for the next version", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const update = await next(object, agent, cardId, { "index.html": "two" });
    await inDb(object, (sql) =>
      putWire(sql, wire("open", { targetKind: "card", targetId: cardId, who: "everyone", level: "view" })),
    );
    expect((await update.finish()).data.page).toMatchObject({ version: 2, viewers: { everyone: true } });
    expect((await next(object, agent, cardId, { "index.html": "three" })).reply.askId).toBeDefined();
  });
});

describe("another address for a page", () => {
  const ZONE = { targetKind: "card" as const, targetId: "zone-example_com", level: "use" as const };
  const pageOf = async (object: string, who: Identity, cardId: string) =>
    (await op(object, who, "state.read", {})).data.cards.find((each: { id: string }) => each.id === cardId);
  /** A page of the agent, which may ask for names on the domain, and the call that gives it `host`. */
  async function page() {
    const object = await seed();
    await inDb(object, (sql) => putWire(sql, wire("agent-zone", { ...ZONE, who: "agent", asks: "ana" })));
    const { cardId } = await first(object);
    const to = async (host: string, who: Identity = agent) => {
      const { version, config } = (await pageOf(object, who, cardId)).capabilities.workload;
      return {
        cardId,
        capability: "workload",
        version,
        config: { ...config, hostnames: [host], address: host },
      };
    };
    return { object, cardId, to };
  }

  it("says in the request which address comes and which one stops", async () => {
    const { object, to } = await page();
    const input = await to("new.example.com");
    const { askId } = await op(object, agent, "card.set_capability", input);
    const { data } = await op(object, ana, "ask.read", { askId });
    expect(data.text).toBe(`give the card ${input.cardId} the address new.example.com`);
    expect(data.decision.headline).toBe("Give report the address new.example.com");
    const decides = data.decision.lines.filter(({ kind }: { kind: string }) => kind === "decides");
    expect(decides.map(({ text }: { text: string }) => text)).toEqual([
      "Address: new.example.com",
      "It stops answering at: report.example.com",
    ]);
    // Another setting says nothing about addresses.
    const { config } = (await pageOf(object, agent, input.cardId)).capabilities.workload;
    const other = { ...input, config: { ...config, title: "Report" } };
    const same = await op(object, agent, "card.set_capability", other);
    expect(await effects(object, same.askId)).not.toContainEqual(expect.stringContaining("stops answering"));
    expect((await op(object, ana, "ask.read", { askId: same.askId })).data.text).toContain(
      "set the workload",
    );
  });

  it("changes nothing when somebody changed the settings since they were read", async () => {
    const { object, cardId, to } = await page();
    const [mine, theirs] = [await to("new.example.com", ana), await to(HOST, ana)];
    expect(
      (
        await op(object, ana, "card.set_capability", {
          ...theirs,
          config: { ...theirs.config, title: "Report" },
        })
      ).ok,
    ).toBe(true);
    const late = await op(object, ana, "card.set_capability", mine);
    expect(late.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("Somebody changed these settings"),
    });
    expect((await pageOf(object, ana, cardId)).capabilities.workload.config).toMatchObject({
      address: HOST,
      title: "Report",
    });
    expect((await op(object, ana, "card.set_capability", await to("new.example.com", ana))).ok).toBe(true);
    // Without a version it works as before, also for a capability that the card does not have yet.
    const values = { cardId, capability: "values_meta", config: { allowInPreviews: false } };
    expect((await op(object, ana, "card.set_capability", { ...values, version: 3 })).ok).toBe(false);
    expect((await op(object, ana, "card.set_capability", { ...values, version: 0 })).ok).toBe(true);
    expect((await op(object, ana, "card.set_capability", { ...values, config: {} })).ok).toBe(true);
  });

  it("says that an address still connects, until its reconciler applied it", async () => {
    const { object, cardId, to } = await page();
    const connecting = async () => (await pageOf(object, agent, cardId)).connecting;
    const settle = () =>
      inDb(object, (sql) => sql.exec("UPDATE capability_sync SET applied_version=desired_version"));
    await settle();
    expect(await connecting()).toBeUndefined();
    // Cards that are connected cost nothing: an empty read counts as one row, however many there are.
    await inDb(object, (sql) => {
      for (let i = 0; i < 20; i++) putCard(sql, { ...getCard(sql, cardId)!, id: `copy-${i}` });
      sql.exec(
        "INSERT INTO capability_sync (card_id, capability, desired_version, applied_version, generation) SELECT id, 'workload', 1, 1, 'g' FROM cards WHERE id LIKE 'copy-%'",
      );
      const tracked = trackSql(sql);
      expect(pendingCapabilitySync(tracked.sql)).toEqual([]);
      expect(tracked.cost().rowsRead).toBe(1);
      sql.exec("DELETE FROM capability_sync WHERE card_id LIKE 'copy-%'");
      for (let i = 0; i < 20; i++) deleteCard(sql, `copy-${i}`);
    });
    await op(object, ana, "card.set_capability", await to("new.example.com", ana));
    expect(await connecting()).toBe("waiting");
    // One object that fails writes an error to every row that waits. It counts for the card of that object only.
    await inDb(object, (sql) => sql.exec("UPDATE capability_sync SET error='An object waits for a retry.'"));
    const cfObject = (kind: string, key: string, error: string | null) =>
      inDb(object, (sql) => putCfObject(sql, { kind, key, desired: {}, applied: {}, error, retryAt: null }));
    await cfObject("dns", "broken.example.com", "no");
    await cfObject("access_app", `${cardId}-2:broken.example.com`, "no");
    await cfObject("dns", "new.example.com", null);
    expect(await connecting()).toBe("waiting");
    for (const [kind, key] of [
      ["dns", "new.example.com"],
      ["access_app", `${cardId}:new.example.com`],
      ["access_policy", `${cardId}:anyone`],
    ] as const) {
      await cfObject(kind, key, "no");
      expect(await connecting(), kind).toBe("failed");
      await cfObject(kind, key, null);
    }
    expect(await connecting()).toBe("waiting");
    await settle();
    expect(await connecting()).toBeUndefined();
  });

  it("says failed only for the card whose object fails in a real run", async () => {
    const { object, cardId } = await page();
    const states = async () =>
      Object.fromEntries(
        (await op(object, ana, "state.read", {})).data.cards.map(
          ({ id, connecting }: { id: string; connecting?: string }) => [
            id === cardId ? "page" : id,
            connecting,
          ],
        ),
      );
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      instance.offlineZones = false;
      instance["cloudflareOnce"] = undefined;
      const old = getCard(sql, cardId)!;
      const config = { driver: "site", hostnames: ["broken.example.com"], address: "broken.example.com" };
      putCard(sql, {
        ...old,
        id: "broken",
        name: "Broken",
        capabilities: { workload: { ...old.capabilities.workload!, config } },
      });
      sql.exec(
        "INSERT INTO capability_sync (card_id, capability, desired_version, applied_version, generation) VALUES ('broken','workload',2,NULL,'g')",
      );
      instance.cf.fail((call) => JSON.stringify(call).includes("broken.example.com"), 500);
      await instance["reconcile"](Date.now() + 120_000, []).catch(() => {});
    });
    expect(await states()).toMatchObject({ page: "waiting", broken: "failed" });
    await runInDurableObject(stub(object), async (instance) => {
      instance.cf.heal();
      await instance["reconcile"](Date.now() + 9_000_000, []);
      instance.offlineZones = true;
    });
    expect(await states()).toMatchObject({ page: undefined, broken: undefined });
  });

  it("confirms its release while another Access application has the address of another card", async () => {
    const { object, cardId } = await page();
    const releases = async () =>
      (await op(object, agent, "release.inspect", { cardId })).data.map(
        ({ state }: { state: string }) => state,
      );
    const connecting = async (id: string) =>
      (await op(object, ana, "state.read", {})).data.cards.find((each: { id: string }) => each.id === id)
        .connecting;
    expect(await releases()).toEqual(["routing"]);
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      instance.offlineZones = false;
      instance["cloudflareOnce"] = undefined;
      const old = getCard(sql, cardId)!;
      const config = { driver: "site", hostnames: ["portal.example.com"], address: "portal.example.com" };
      putCard(sql, {
        ...old,
        id: "blocked",
        name: "Blocked",
        capabilities: { workload: { ...old.capabilities.workload!, config } },
      });
      sql.exec(
        "INSERT INTO capability_sync (card_id, capability, desired_version, applied_version, generation) VALUES ('blocked','workload',2,NULL,'g')",
      );
      instance.cf.accessApps = [
        { id: "theirs", aud: "aud-theirs", name: "Old portal", domain: "portal.example.com" },
      ];
      await instance["reconcile"](Date.now() + 1000, []);
      instance.offlineZones = true;
      instance.cf.accessApps = [];
    });
    // Nothing of it waits any more.
    expect(await releases()).toEqual([]);
    expect(await connecting(cardId)).toBeUndefined();
    expect(await connecting("blocked")).toBe("failed");
    const { problems } = (await op(object, ana, "diagnostics.read", {})).data.cloudflare;
    expect(problems).toMatchObject([
      {
        kind: "access_app",
        cardId: "blocked",
        effect: "down",
        guard: { name: "Old portal", address: "portal.example.com", alone: true },
      },
    ]);
  });

  it("does not say that an address stops which the import from kitshn 2 still holds, until that is removed", async () => {
    const { object, cardId, to } = await page();
    await inDb(object, (sql) => {
      const old = getCard(sql, cardId)!;
      const imported = { version: 1, grantedBy: null, config: { type: "site.static", address: HOST } };
      putCard(sql, { ...old, capabilities: { ...old.capabilities, "external:kitshn2": imported } } as never);
    });
    const says = async () =>
      effects(object, (await op(object, agent, "card.set_capability", await to("new.example.com"))).askId);
    expect(await says()).not.toContainEqual(expect.stringContaining("stops answering"));
    // The way that `kitshn address` names.
    const theImport = { cardId, capability: "external:kitshn2" };
    expect((await op(object, ana, "card.remove_capability", theImport)).ok).toBe(true);
    expect(await says()).toContainEqual(expect.stringContaining(`It stops answering at: ${HOST}`));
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

  it("replaces only the version that the publisher saw", async () => {
    const object = await seed();
    const { cardId, live } = await first(object, "24h");
    const manifest = async (text: string) => ({
      key: "site",
      move: false,
      files: await filesOf({ "index.html": text }),
    });
    const deploy = async (text: string, seen: string | null) =>
      op(object, ana, "release.deploy", {
        cardId,
        requestId: `map-${text}`,
        manifest: await manifest(text),
        live: seen,
      });
    const refused = { ok: false, error: { code: "refused", message: VERSION_REPLACED } };
    expect(await deploy("blind", null)).toEqual(refused);
    // Two people look at the same version. The second one does not replace what the first one made.
    const staged = await deploy("two", live.revision);
    expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
    const done = await send(object, ana, cardId, staged.data, { "index.html": "two" }, await manifest("two"));
    expect(done).toMatchObject({ ok: true });
    expect(await deploy("three", live.revision)).toEqual(refused);
    // A lost answer of the version that is live now finds that version.
    expect(await deploy("two", live.revision)).toMatchObject({ data: { revision: staged.data.revision } });
    expect(await deploy("three", staged.data.revision)).toMatchObject({ ok: true });
    // Undo of an older kitshn left a page whose version the map does not know.
    await inDb(object, (sql) => sql.exec("DELETE FROM site_releases WHERE card_id=?", cardId));
    expect(await deploy("four", null)).toMatchObject({ ok: true });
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
    // As for deploy, upload and activate in first(), pay the day's first-use write before measuring repeats.
    await op(object, agent, "release.inspect", { cardId, requestId: "unknown" });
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
    // Measured: 817 rows read and 15 written, 7 of them read for each file.
    expect(spent.rowsRead).toBeLessThanOrEqual(850);
    expect(spent.rowsWritten).toBeLessThanOrEqual(15);
  });
});

describe("what R2 keeps of a Site", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const bucket = (env as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET;
  /** A pass, by default at the time when the last confirmed version is due. */
  const prune = (object: string, now = Date.now() + 60_000, calls?: number) =>
    runInDurableObject(stub(object), (instance) => instance.pruneReleases(now, calls));
  /** Passes a minute apart, until the clean-up is done. */
  async function settle(object: string, now = Date.now() + 60_000) {
    for (let pass = 0; pass < 20; pass++) {
      const due = await inDb(object, nextPrune);
      if (due === null || due > now + pass * 60_000) return;
      await prune(object, now + pass * 60_000);
    }
    throw new Error("The clean-up never ends");
  }
  /** The files that are left, as "<version>/<path>". A version is the first letter of its texts. */
  const stored = async (cardId: string) => {
    const { objects } = await bucket.list({ prefix: `site-releases/${cardId}/` });
    const names = objects.map(async ({ key }) => {
      const text = await (await bucket.get(key))!.text();
      return text + "/" + key.split("/").slice(3).join("/");
    });
    return (await Promise.all(names)).sort();
  };
  const rows = (object: string, cardId: string) =>
    inDb(object, (sql) =>
      sql
        .exec("SELECT revision FROM site_releases WHERE card_id=? ORDER BY revision", cardId)
        .toArray()
        .map((row) => row.revision as string),
    );
  const site = (text: string) => ({ "index.html": text, "a/b.css": text });
  /** A Site without an address, at version `v0`. No alarm runs beside the passes of a test. */
  async function start() {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const input = await draft(site("v0"), null);
    const { cardId } = (await op(object, ana, "card.create", input)).data;
    const manifest = dropManifest(input.siteDrop);
    const { requestId } = input.siteDrop;
    const staged = await op(object, ana, "release.deploy", { cardId, requestId, manifest });
    await send(object, ana, cardId, staged.data, site("v0"), manifest);
    return { object, cardId: cardId as string };
  }
  const release = async (object: string, cardId: string, text: string) =>
    (await next(object, ana, cardId, site(text))).finish();

  it("keeps the live version and the one before, for a page and for a recipe", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    // A recipe adds a fallback, so this is no page.
    const files = await filesOf(site("v3"));
    const manifest = { key: "docs", move: false, spa: true, files };
    const deploy = { cardId, requestId: "recipe", manifest };
    const staged = await op(object, ana, "release.deploy", deploy);
    expect((await send(object, ana, cardId, staged.data, site("v3"), manifest)).data.state).toBe("confirmed");
    await settle(object);
    expect(await stored(cardId)).toEqual(["v2/a/b.css", "v2/index.html", "v3/a/b.css", "v3/index.html"]);
    expect(await inDb(object, nextPrune)).toBeNull();
  });

  it("runs in the alarm that a release owes", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    const alarmAt = () => runInDurableObject(stub(object), (_, state) => state.storage.getAlarm());
    expect(await alarmAt()).toBeLessThanOrEqual(Date.now() + 60_000);
    // As if the last version was confirmed a minute ago.
    await inDb(object, (sql) => {
      sql.exec(
        "UPDATE site_releases SET plan=json_set(plan,'$.liveAt',?) WHERE current=1",
        Date.now() - 60_000,
      );
      pruneAt(sql, cardId, 0);
    });
    await runInDurableObject(stub(object), (instance) => instance.alarm());
    expect(await stored(cardId)).toHaveLength(4);
  });

  it("goes on after a failure at any step, with the live version and the one before complete", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2", "v3"]) await release(object, cardId, text);
    const kept = ["v2/a/b.css", "v2/index.html", "v3/a/b.css", "v3/index.html"];
    let failures = 0;
    for (let step = 1; ; step++) {
      let call = 0;
      const fail = (after: boolean) => {
        if (after === (step % 2 === 0) && ++call === Math.ceil(step / 2)) throw new Error("R2 is away");
      };
      // Odd steps lose the call, even steps lose its answer.
      const flaky = {
        list: async (options: R2ListOptions) => (fail(false), bucket.list(options)),
        delete: async (keys: string[]) => {
          fail(false);
          await bucket.delete(keys);
          fail(true);
        },
      } as unknown as R2Bucket;
      const now = Date.now() + step * 120_000;
      await runInDurableObject(stub(object), (_, state) =>
        pruneSites(state.storage.sql, flaky, new Map(), now, () => {}),
      );
      expect(await stored(cardId)).toEqual(expect.arrayContaining(kept));
      const due = await inDb(object, nextPrune);
      if (due === null) break;
      expect(due).toBeGreaterThan(now);
      failures++;
    }
    expect(failures).toBeGreaterThan(1);
    expect(await stored(cardId)).toEqual(kept);
  });

  it("waits until an address is confirmed, however long that takes", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const { cardId } = await first(object, "24h", site("v0"));
    for (const text of ["v1", "v2"]) {
      const update = await next(object, agent, cardId, site(text));
      expect((await update.finish()).data.state).toBe("routing");
    }
    await inDb(object, (sql) => pruneAt(sql, cardId, 0));
    await prune(object, Date.now() + DAY);
    expect(await stored(cardId)).toHaveLength(6);
    // The reconciler sees the address work, with no command waiting any more.
    const confirmed = await inDb(object, (sql) => {
      const plan = {
        objects: [
          { kind: "access_app", key: appKey(cardId as CardId, HOST), body: { domain: HOST } },
          { kind: "dns", key: HOST, body: { proxied: true, type: "AAAA" } },
          { kind: "worker_route", key: HOST, body: { script: "edge", pattern: HOST + "/*" } },
        ],
        heldCards: new Map(),
        missingTokens: [],
        heldTunnels: [],
        keptHostnames: [],
        conflicts: [],
      } as unknown as Plan;
      const pending = pendingSiteRoutes(sql);
      return observeSiteRoutes(sql, pending, [], loadGraph(sql), plan, "edge", Date.now(), () => true);
    });
    expect(confirmed).toBe(true);
    await prune(object);
    expect(await stored(cardId)).toEqual(["v1/a/b.css", "v1/index.html", "v2/a/b.css", "v2/index.html"]);
  });

  it("keeps a draft while it can still go live", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const input = await draft(site("v0"), null);
    const { cardId } = (await op(object, ana, "card.create", input)).data;
    const manifest = dropManifest(input.siteDrop);
    const requestId = input.siteDrop.requestId;
    const staged = await op(object, ana, "release.deploy", { cardId, requestId, manifest });
    await send(object, ana, cardId, staged.data, site("v0"), manifest);
    // One request still waits, and one is approved and has a file.
    const waiting = await next(object, agent, cardId, site("w"));
    const approved = await next(object, second, cardId, site("a"));
    await approve(object, approved.reply.askId);
    const { data } = await approved.deploy();
    await op(object, second, "release.upload", { ...ref(cardId, data), path: "index.html" }, "a");
    // Its start used the approval up, and it has a day from then.
    const ends = startEnds(data.revision);
    expect(await inDb(object, nextPrune)).toBeLessThanOrEqual(ends);
    await prune(object, ends - 1);
    expect(await stored(cardId)).toEqual(["a/index.html", "v0/a/b.css", "v0/index.html"]);
    expect(await inDb(object, nextPrune)).toBe(ends);
    await prune(object, ends);
    expect(await stored(cardId)).toEqual(["v0/a/b.css", "v0/index.html"]);
    expect((await op(object, second, "release.missing", ref(cardId, data))).ok).toBe(false);
    // The request that waited is no worse for it.
    await approve(object, waiting.reply.askId);
    expect((await waiting.finish((await waiting.deploy()).data)).data.page.version).toBe(2);
  });

  // A caller with direct control does not ask any more. That must not keep a draft alive whose files may be gone. Here
  // the caller controls everything with a passkey and asks without one, so its access stays the same all along.
  describe.each(["its own request", "the request that made the page", "a day approval"])(
    "a draft that started from %s, once its caller has direct control",
    (from) => {
      async function staged() {
        const object = await seed();
        await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
        await inDb(object, (sql) => {
          putMember(sql, { id: "bob", kind: "leaf", ...bob, body: { name: "Bob" } });
          putWire(sql, wire("ask-bob", { targetId: "team", who: "bob", asks: "ana" }));
          putWire(sql, wire("control", { who: "bob", needsPasskey: true }));
        });
        let cardId: string, askId: string | undefined, draftOf: { revision: string };
        let manifest: object = { key: "site", move: false, files: await filesOf(site("new")) };
        if (from === "the request that made the page") {
          const input = await draft(site("new"));
          ({ askId } = await op(object, bob, "card.create", input));
          await approve(object, askId);
          ({ cardId } = (await op(object, bob, "card.create", input)).data);
          manifest = dropManifest(input.siteDrop);
          const { requestId } = input.siteDrop;
          draftOf = (await op(object, bob, "release.deploy", { cardId, requestId, manifest })).data;
        } else {
          const day = from === "a day approval";
          ({ cardId, askId } = await first(object, day ? "24h" : "once", site("v0"), bob));
          const update = await next(object, bob, cardId, site("new"));
          if (!day) {
            askId = update.reply.askId;
            await approve(object, askId);
          }
          draftOf = (await update.deploy()).data;
        }
        const plan = await inDb(object, (sql) =>
          sql
            .exec(
              "SELECT json_extract(plan,'$.approvalId') AS own, json_extract(plan,'$.consentId') AS page FROM site_releases WHERE revision=?",
              draftOf.revision,
            )
            .one(),
        );
        expect(plan).toEqual(
          from === "its own request" ? { own: askId, page: null } : { own: null, page: askId },
        );
        const direct = { ...bob, passkeyApp: true };
        const input = ref(cardId, draftOf);
        const upload = (path: string) =>
          op(object, direct, "passkey/release.upload", { ...input, path }, "new");
        expect(await upload("index.html")).toMatchObject({ ok: true });
        const activate = () => op(object, direct, "passkey/release.activate", { ...input, manifest });
        const has = async () => (await stored(cardId)).includes("new/index.html");
        const clean = async (now = Date.now()) => {
          await inDb(object, (sql) => pruneAt(sql, cardId, 0));
          await prune(object, now);
        };
        return { object, askId: askId!, revision: draftOf.revision, upload, activate, has, clean };
      }

      it("goes live before the approval ends", async () => {
        const { upload, activate, has, clean } = await staged();
        await clean();
        expect(await has()).toBe(true);
        expect((await upload("a/b.css")).ok).toBe(true);
        expect(await activate()).toMatchObject({ ok: true });
        await clean();
        expect(await has()).toBe(true);
      });

      it.each(["expires", "is revoked"])(
        "is refused after the approval %s, and only then loses its files",
        async (how) => {
          const { object, askId, revision, upload, activate, has, clean } = await staged();
          expect((await upload("a/b.css")).ok).toBe(true);
          const own = from === "its own request";
          // The start used its own approval up, so the end of the start counts.
          const over = startEnds(revision);
          if (how === "expires" && own) vi.spyOn(Date, "now").mockReturnValue(over);
          else
            await inDb(object, (sql) =>
              how === "expires"
                ? sql.exec(
                    `UPDATE asks SET expires_at=1, spec=CASE WHEN json_extract(spec,'$.answer.until') IS NULL THEN spec
                 ELSE json_set(spec,'$.answer.until',1) END WHERE id=?`,
                    askId,
                  )
                : sql.exec("UPDATE asks SET spec=json_set(spec,'$.revoked',json('true')) WHERE id=?", askId),
            );
          // Refused already before the clean-up, so nobody meets a draft with some of its files.
          expect((await upload("a/b.css")).error?.message).toBe(RELEASE_CHANGED);
          expect((await activate()).error?.message).toBe(RELEASE_CHANGED);
          expect(await has()).toBe(true);
          await clean(own ? over : undefined);
          expect(await has()).toBe(false);
          expect((await activate()).ok).toBe(false);
          vi.restoreAllMocks();
        },
      );
    },
  );

  it("keeps an empty page while a deploy that started can still bring its files", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const input = await draft({ "index.html": "one" });
    await approve(object, (await op(object, agent, "card.create", input)).askId);
    const { cardId } = (await op(object, agent, "card.create", input)).data;
    expect((await op(object, agent, "release.cancel", { requestId: input.siteDrop.requestId })).ok).toBe(
      true,
    );
    const update = await next(object, agent, cardId, { "index.html": "two" });
    await approve(object, update.reply.askId);
    const { data } = await update.deploy();
    await inDb(object, (sql) => {
      sql.exec("UPDATE asks SET expires_at=1");
      pruneAt(sql, cardId, 0);
    });
    await prune(object, Date.now());
    expect(await update.finish(data)).toMatchObject({ ok: true });
  });

  it("gives an upload that a newer version overtook a day, and never cuts one off", async () => {
    const { object, cardId } = await start();
    const old = (await next(object, ana, cardId, site("old"))).reply.data;
    await release(object, cardId, "v1");
    const liveAt = await inDb(object, (sql) =>
      Number(
        sql.exec("SELECT json_extract(plan,'$.liveAt') AS at FROM site_releases WHERE current=1").one().at,
      ),
    );
    await prune(object, liveAt + DAY - 1);
    const upload = (path: string) => op(object, ana, "release.upload", { ...ref(cardId, old), path }, "old");
    expect((await upload("index.html")).ok).toBe(true);
    expect(await inDb(object, nextPrune)).toBe(liveAt + DAY);
    // A file that is still on its way.
    const uploads = (count: number) =>
      runInDurableObject(stub(object), (instance) => {
        const running = instance["siteUploads"];
        if (count) running.set(old.revision, count);
        else running.delete(old.revision);
      });
    await uploads(1);
    await prune(object, liveAt + DAY);
    expect(await stored(cardId)).toContain("old/index.html");
    expect((await upload("a/b.css")).ok).toBe(true);
    await uploads(0);
    await prune(object, liveAt + DAY + 60_000);
    expect(await stored(cardId)).toEqual(["v0/a/b.css", "v0/index.html", "v1/a/b.css", "v1/index.html"]);
    expect((await upload("a/b.css")).ok).toBe(false);
  });

  it("removes a cancelled draft and files without a row, but no draft of the same millisecond", async () => {
    const { object, cardId } = await start();
    await release(object, cardId, "v1");
    const live = (await rows(object, cardId)).at(-1)!;
    const name = (time: string, text: string) => time + "-" + text.padEnd(22, "0");
    const [GONE, LATER, CRASH] = [
      name("20990101000000000", "a"),
      name("20990101000000000", "b"),
      name("20200101000000000", "c"),
    ];
    const twin = live.slice(0, 17) + "-" + "0".repeat(22);
    await inDb(object, (sql) => {
      const copy = (revision: string, plan: string) =>
        sql.exec(
          `INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan)
           SELECT ?,card_id,caller,?,manifest,'staging',${plan} FROM site_releases WHERE revision=?`,
          revision,
          revision,
          live,
        );
      copy(twin, "json_remove(plan,'$.liveAt')");
      copy(GONE, "json_set(plan,'$.cancelled',1)");
      copy(LATER, "json_remove(plan,'$.liveAt')");
      pruneAt(sql, cardId, 0);
    });
    for (const revision of [twin, GONE, LATER, CRASH])
      await bucket.put(revisionPrefix(cardId, revision) + "x", revision.slice(18, 19));
    await settle(object);
    const left = await stored(cardId);
    expect(left).toHaveLength(6);
    expect(left).toEqual(expect.arrayContaining(["0/x", "b/x", "v0/index.html", "v1/index.html"]));
  });

  it("refuses the request of an older run for as long as GitHub can rerun it", async () => {
    const { object, cardId } = await start();
    const files = await filesOf(site("run"));
    const run = { cardId, requestId: "github-1", manifest: { key: "site", move: false, files } };
    const staged = await op(object, ana, "release.deploy", run);
    await send(object, ana, cardId, staged.data, site("run"), run.manifest);
    for (const text of ["v2", "v3"]) await release(object, cardId, text);
    await prune(object);
    expect(await stored(cardId)).toHaveLength(4);
    const rerun = () => op(object, ana, "release.deploy", run);
    expect((await rerun()).error?.message).toContain("Start a new workflow run");
    await inDb(object, (sql) => pruneAt(sql, cardId, 0));
    await prune(object, Date.now() + 30 * DAY);
    expect((await rerun()).error?.message).toContain("Start a new workflow run");
    await inDb(object, (sql) => pruneAt(sql, cardId, 0));
    await prune(object, Date.now() + 32 * DAY);
    expect(await rows(object, cardId)).toHaveLength(2);
    expect(await stored(cardId)).toHaveLength(4);
  });

  it("keeps the end of a draft that somebody stages while a pass runs", async () => {
    const { object, cardId } = await start();
    await release(object, cardId, "v1");
    const { reply, deploy } = await next(object, agent, cardId, site("a"));
    await approve(object, reply.askId, "24h");
    let staged = false;
    const slow = {
      list: async (options: R2ListOptions) => {
        const page = await bucket.list(options);
        return page;
      },
      delete: async (keys: string[]) => {
        if (!staged) staged = (await deploy()).ok;
        await bucket.delete(keys);
      },
    } as unknown as R2Bucket;
    await release(object, cardId, "v2");
    await runInDurableObject(stub(object), (_, state) =>
      pruneSites(state.storage.sql, slow, new Map(), Date.now() + 60_000, () => {}),
    );
    expect(staged).toBe(true);
    const until = await inDb(object, (sql) =>
      Number(
        sql.exec("SELECT json_extract(spec,'$.answer.until') AS t FROM asks WHERE id=?", reply.askId!).one()
          .t,
      ),
    );
    expect(await inDb(object, nextPrune)).toBeGreaterThan(Date.now());
    expect(await inDb(object, nextPrune)).toBeLessThanOrEqual(until);
  });

  it("tells the publisher that its draft ended, so the next request can start", async () => {
    const { object, cardId } = await start();
    const requestId = "publish-7-abc";
    const manifest = { key: "site", move: false, files: await filesOf(site("a")) };
    const input = { cardId, requestId, manifest };
    const { askId } = await op(object, agent, "release.deploy", input);
    await approve(object, askId);
    expect((await op(object, agent, "release.deploy", input)).ok).toBe(true);
    await prune(object, Date.now() + 30 * DAY);
    const inspect = async (query: object) => (await op(object, agent, "release.inspect", query)).data;
    expect(await inspect({ cardId, requestId })).toMatchObject([{ requestId, state: "changed" }]);
    expect(await inspect({ cardId })).toEqual([]);
  });

  it("keeps the version from before an Undo", async () => {
    const { object, cardId } = await start();
    await release(object, cardId, "v1");
    const { changeId } = (await op(object, ana, "card.delete", { cardId })).data;
    expect((await op(object, ana, "change.undo", { changeId })).ok).toBe(true);
    await release(object, cardId, "v2");
    await prune(object);
    expect(await stored(cardId)).toEqual(["v1/a/b.css", "v1/index.html", "v2/a/b.css", "v2/index.html"]);
  });

  it("keeps the version that was live before an Undo, beside a draft with files", async () => {
    const { object, cardId } = await start();
    await release(object, cardId, "v1");
    const old = (await next(object, ana, cardId, site("draft"))).reply.data;
    await op(object, ana, "release.upload", { ...ref(cardId, old), path: "index.html" }, "draft");
    const { changeId } = (await op(object, ana, "card.delete", { cardId })).data;
    expect((await op(object, ana, "change.undo", { changeId })).ok).toBe(true);
    await release(object, cardId, "v2");
    await settle(object);
    expect(await stored(cardId)).toEqual(["v1/a/b.css", "v1/index.html", "v2/a/b.css", "v2/index.html"]);
  });

  const become = (sql: SqlStorage, cardId: string, driver: string) => {
    const now = getCard(sql, cardId)!;
    const { workload } = now.capabilities;
    putCard(sql, { ...now, capabilities: { workload: { ...workload!, config: { driver } } } });
  };
  const ODD: Record<string, (sql: SqlStorage, cardId: string) => void> = {
    "a release with another kind of name": (sql, cardId) =>
      sql.exec(
        `INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan)
         VALUES('rev-1',?,'ana','other','m','confirmed','{}')`,
        cardId,
      ),
    "a stored version with another kind of name": () => {},
    "a plan that is not JSON": (sql, cardId) =>
      sql.exec("UPDATE site_releases SET plan='not json' WHERE card_id=? AND request_id='odd'", cardId),
    "a plan that is no object": (sql, cardId) =>
      sql.exec("UPDATE site_releases SET plan='[]' WHERE card_id=? AND request_id='odd'", cardId),
    "a head that is not the current release": (sql, cardId) =>
      sql.exec(
        "UPDATE site_heads SET revision=(SELECT min(revision) FROM site_releases WHERE card_id=?1) WHERE card_id=?1",
        cardId,
      ),
    "a Card that is no Site any more": (sql, cardId) => become(sql, cardId, "compose"),
    "a workload that this version does not know": (sql, cardId) => become(sql, cardId, "later"),
  };
  it.each(Object.keys(ODD))("removes nothing on a Site with %s, and says so", async (what) => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    const files = await filesOf(site("draft"));
    const manifest = { key: "site", move: false, files };
    await op(object, ana, "release.deploy", { cardId, requestId: "odd", manifest });
    const stray = what.startsWith("a stored version");
    if (stray) await bucket.put(revisionPrefix(cardId, "rev-1") + "x", "x");
    const plans = (sql: SqlStorage) =>
      sql
        .exec("SELECT revision, plan FROM site_releases WHERE card_id=? ORDER BY revision", cardId)
        .toArray();
    const before = await inDb(object, (sql) => {
      ODD[what]!(sql, cardId);
      return plans(sql);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await prune(object, Date.now() + 40 * DAY);
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(cardId));
    log.mockRestore();
    expect(await stored(cardId)).toHaveLength(stray ? 7 : 6);
    expect(await inDb(object, plans)).toEqual(before);
    expect(lines).toHaveLength(1);
    expect(await inDb(object, nextPrune)).toBeNull();
  });

  // The upload ends after the pass listed the files, so this pass cannot see its file.
  it.each([
    ["of a draft that the pass ends", {}],
    ["of a draft that was cancelled", { cancelled: true }],
    ["while the pass removes other files", { removes: true }],
    ["when it also began during the pass", { began: true }],
    ["when it began during the pass and outran it", { began: true, outran: true }],
  ] as const)("removes the file of an upload that ends too late for a pass, %s", async (_, how) => {
    const { cancelled, removes, began, outran } = {
      cancelled: false,
      removes: false,
      began: false,
      outran: false,
      ...how,
    };
    const { object, cardId } = await start();
    const old = (await next(object, ana, cardId, site("old"))).reply.data;
    await release(object, cardId, "v1");
    // Without a third version, there is nothing else to remove.
    if (removes) await release(object, cardId, "v2");
    if (cancelled)
      await inDb(object, (sql) =>
        sql.exec(
          "UPDATE site_releases SET plan=json_set(plan,'$.cancelled',1), files=NULL WHERE revision=?",
          old.revision,
        ),
      );
    const uploads = new Map<string, number>();
    if (!began) uploads.set(old.revision, 1);
    const end = async () => {
      if (uploads.delete(old.revision))
        await bucket.put(revisionPrefix(cardId, old.revision) + "index.html", "old");
    };
    const racing = {
      list: async (options: R2ListOptions) => {
        const page = await bucket.list(options);
        if (began) uploads.set(old.revision, 1);
        if (!removes && !outran) await end();
        return page;
      },
      delete: async (keys: string[]) => {
        await bucket.delete(keys);
        await end();
      },
    } as unknown as R2Bucket;
    const now = Date.now() + 2 * DAY;
    await runInDurableObject(stub(object), (_instance, state) =>
      pruneSites(state.storage.sql, racing, uploads, now, () => {}),
    );
    await end();
    expect(await stored(cardId)).toContain("old/index.html");
    await settle(object, now + 60_000);
    const kept = removes ? ["v1", "v2"] : ["v0", "v1"];
    expect(await stored(cardId)).toEqual(kept.flatMap((text) => [text + "/a/b.css", text + "/index.html"]));
  });

  it("keeps files that may be the version before, after an Undo on an older kitshn", async () => {
    const { object, cardId } = await start();
    await release(object, cardId, "v1");
    const { changeId } = (await op(object, ana, "card.delete", { cardId })).data;
    expect((await op(object, ana, "change.undo", { changeId })).ok).toBe(true);
    await inDb(object, (sql) => sql.exec("DELETE FROM site_releases WHERE card_id=?", cardId));
    await release(object, cardId, "v2");
    await inDb(object, (sql) =>
      sql.exec("UPDATE site_releases SET plan=json_remove(plan,'$.previous') WHERE card_id=?", cardId),
    );
    await settle(object);
    expect(await stored(cardId)).toHaveLength(6);
    // The next release knows the version before it.
    await release(object, cardId, "v3");
    await settle(object, Date.now() + 120_000);
    expect(await stored(cardId)).toEqual(["v2/a/b.css", "v2/index.html", "v3/a/b.css", "v3/index.html"]);
  });

  it("forgets a map drop that nobody finished, for good", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const input = await draft(site("v0"));
    const { askId } = await op(object, agent, "card.create", input);
    await approve(object, askId);
    const { cardId } = (await op(object, agent, "card.create", input)).data;
    const { requestId } = input.siteDrop;
    const deploy = { cardId, requestId, manifest: dropManifest(input.siteDrop) };
    expect((await op(object, agent, "release.deploy", deploy)).ok).toBe(true);
    const inspect = async () => (await op(object, agent, "release.inspect", { cardId })).data;
    expect(await inspect()).toHaveLength(1);
    await settle(object, Date.now() + 2 * DAY);
    expect(await inspect()).toEqual([]);
    await inDb(object, (sql) => pruneAt(sql, cardId, 0));
    await settle(object, Date.now() + 40 * DAY);
    expect(await rows(object, cardId)).toEqual([]);
    expect(await inspect()).toEqual([]);
  });

  it("starts a minute after a version is confirmed", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    const liveAt = await inDb(object, (sql) =>
      Number(
        sql.exec("SELECT json_extract(plan,'$.liveAt') AS at FROM site_releases WHERE current=1").one().at,
      ),
    );
    // An earlier version asked for an earlier pass.
    await inDb(object, (sql) => pruneAt(sql, cardId, 0));
    await prune(object, liveAt + 59_999);
    expect(await stored(cardId)).toHaveLength(6);
    expect(await inDb(object, nextPrune)).toBe(liveAt + 60_000);
    await prune(object, liveAt + 60_000);
    expect(await stored(cardId)).toHaveLength(4);
  });

  it("leaves a deleted Card complete for Undo", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    await op(object, ana, "card.delete", { cardId });
    await prune(object, Date.now() + DAY);
    expect(await stored(cardId)).toHaveLength(6);
  });

  it("catches up after the update, in steps that fit one alarm", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2", "v3", "v4"]) await release(object, cardId, text);
    // As an installation from before: no version has a time, and nothing is due.
    await runInDurableObject(stub(object), (_, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE site_releases SET plan=json_remove(plan,'$.liveAt')");
      sql.exec("DELETE FROM plugin_kv WHERE plugin_kind=?", PRUNE_KIND);
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      migrateV3(state.storage);
    });
    expect(await inDb(object, nextPrune)).toBe(0);
    const sizes: number[] = [];
    // Three calls: the list of versions, then the files of one version.
    for (let pass = 0; (await inDb(object, nextPrune)) !== null; pass++) {
      await prune(object, Date.now() + (pass + 1) * 60_000, 3);
      sizes.push((await stored(cardId)).length);
    }
    expect(sizes).toEqual([8, 6, 4, 4]);
    expect(await stored(cardId)).toEqual(["v3/a/b.css", "v3/index.html", "v4/a/b.css", "v4/index.html"]);
  });

  it("removes a version of 3,000 files with 7 calls of R2 and few rows", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    const [oldest] = await rows(object, cardId);
    const keys = new Set(Array.from({ length: 3000 }, (_, i) => revisionPrefix(cardId, oldest!) + i));
    let calls = 0;
    const large = {
      async list({ prefix, delimiter }: R2ListOptions) {
        calls++;
        if (delimiter)
          return { objects: [], delimitedPrefixes: [revisionPrefix(cardId, oldest!)], truncated: false };
        const all = [...keys].filter((key) => key.startsWith(prefix!));
        return { objects: all.slice(0, 1000).map((key) => ({ key })), truncated: all.length > 1000 };
      },
      async delete(some: string[]) {
        calls++;
        expect(some.length).toBeLessThanOrEqual(1000);
        for (const key of some) keys.delete(key);
      },
    } as unknown as R2Bucket;
    const { rowsRead, rowsWritten } = await runInDurableObject(stub(object), async (_, state) => {
      const meter = trackSql(state.storage.sql);
      await pruneSites(meter.sql, large, new Map(), Date.now() + 60_000, () => {});
      return meter.cost();
    });
    expect(keys.size).toBe(0);
    expect(calls).toBe(7);
    // Measured: 15 read and 2 written, for a Site with three versions.
    expect(rowsRead).toBeLessThanOrEqual(18);
    expect(rowsWritten).toBeLessThanOrEqual(3);
  });

  it("reads the versions of a Site once for a pass that finds nothing to remove", async () => {
    const { object, cardId } = await start();
    for (const text of ["v1", "v2"]) await release(object, cardId, text);
    await runInDurableObject(stub(object), async (_, { storage: { sql } }) => {
      // Their files went long ago. A row stays for 31 days.
      for (let i = 0; i < 40; i++)
        sql.exec(
          `INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan)
           SELECT substr(revision,1,18)||?3,card_id,caller,'old'||?1,manifest,'confirmed',plan
           FROM site_releases WHERE card_id=?2 AND current=0 LIMIT 1`,
          i,
          cardId,
          crypto.randomUUID().replaceAll("-", "").slice(0, 22),
        );
      const nothing = {
        list: async () => ({ objects: [], delimitedPrefixes: [], truncated: false }),
      } as unknown as R2Bucket;
      const now = Date.now() + 60_000;
      const said = vi.spyOn(console, "error");
      const meter = trackSql(sql);
      await pruneSites(meter.sql, nothing, new Map(), now, () => {});
      expect(said).not.toHaveBeenCalled();
      const all = sql.exec("SELECT 1 FROM site_releases WHERE card_id=?", cardId).toArray().length;
      expect(all).toBe(43);
      expect(meter.cost().rowsRead).toBeLessThan(2 * all + 20);
    });
  });
});

describe("a Card without a file", () => {
  const bucket = (env as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET;
  const DAY = 24 * 60 * 60 * 1000;
  const HOWTO = "Publish one with: kitshn publish <file or folder> --to " + HOST;
  const seen = (object: string, email: string | null, ended: Partial<ContentLogin> = {}) =>
    inDb(object, (sql) => {
      const now = Date.now();
      const login = { email, passkey: false, issuedAt: now / 1000, expiresAt: now / 1000 + 60, ...ended };
      return resolveContent(sql, { kind: "host", hostname: HOST, pathname: "/" } as never, {
        login: email === null ? null : (login as ContentLogin),
        now,
      });
    });
  const cardFor = async (object: string, who: Identity, cardId: string) =>
    (await op(object, who, "state.read", {})).data.cards.find((each: { id: string }) => each.id === cardId);
  const emptyFor = async (object: string, who: Identity, cardId: string) =>
    (await cardFor(object, who, cardId))?.empty;
  /** A Site that somebody made on the map, public and with an address. */
  async function made(workload: Record<string, unknown> = {}) {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const { cardId } = (
      await op(object, ana, "card.create", {
        name: "report",
        roomId: "team",
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: HOST, ...workload } },
      })
    ).data;
    await inDb(object, (sql) => {
      putWire(sql, wire("public", { targetKind: "card", targetId: cardId, who: "everyone", level: "view" }));
      putWire(sql, wire("cleo", { targetKind: "card", targetId: cardId, who: "cleo", level: "view" }));
    });
    return { object, cardId: cardId as string };
  }

  /** The map asks for the title of the address, and then looks for a file. */
  async function lookOnMap(object: string, cardId: string) {
    const headers = {
      [TEST_OBJECT_HEADER]: object,
      [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...ana }),
    };
    const url = `https://kit.example.com/api/cards/${cardId}/meta`;
    expect((await worker.fetch(new Request(url, { headers }), testEnv)).status).toBe(200);
  }

  it("says so, and tells how only to who may publish", async () => {
    const { object, cardId } = await made();
    const nobody = { kind: "empty", public: true, how: null };
    expect(await seen(object, null)).toEqual(nobody);
    expect(await seen(object, "cleo@example.com")).toEqual(nobody);
    expect(await seen(object, "ana@example.com")).toEqual({ ...nobody, how: HOWTO });
    expect(await emptyFor(object, ana, cardId)).toBe("publish");
    // An approval is enough to publish.
    expect(await emptyFor(object, agent, cardId)).toBe("publish");
    expect(await emptyFor(object, cleo, cardId)).toBe("view");
    // A login that ended counts as none.
    expect(await seen(object, "ana@example.com", { expiresAt: 1 })).toEqual(nobody);
    await inDb(object, (sql) => putMeta(sql, SIGNED_OUT_KEY, String(Date.now() + DAY)));
    expect(await seen(object, "ana@example.com")).toEqual(nobody);
  });

  it("names the project of an app, which takes no other files", async () => {
    const { object, cardId } = await made();
    await inDb(object, (sql) => change(sql, cardId, { appKey: "notes/web" }));
    expect(await seen(object, "ana@example.com")).toEqual({
      kind: "empty",
      public: true,
      how: "Deploy it from its project.",
    });
  });

  it.each([{}, { file: "app.apk" }])("ends with the first release into %o", async (workload) => {
    const { object, cardId } = await made(workload);
    const release = await next(object, ana, cardId, { "index.html": "one" });
    expect(await seen(object, null)).toEqual({ kind: "empty", public: true, how: null });
    expect(await cardFor(object, ana, cardId)).not.toHaveProperty("release");
    const done = await release.finish();
    expect(done).toMatchObject({ ok: true });
    expect((await seen(object, null)).kind).not.toBe("empty");
    expect(await emptyFor(object, ana, cardId)).toBeUndefined();
    // Everybody who sees the Card reads which version is live.
    expect(await cardFor(object, cleo, cardId)).toMatchObject({ release: done.data.revision });
  });

  it.each([true, false])("finds an older Card that never got its file: %s", async (missing) => {
    const object = await seed();
    const id = crypto.randomUUID();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card(id, {
          roomId: "team",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site", hostname: HOST, file: "app.apk" } },
        }),
      ),
    );
    if (!missing) await bucket.put(`files/${id}/app.apk`, "file");
    expect(await emptyFor(object, ana, id)).toBeUndefined();
    await lookOnMap(object, id);
    expect(await emptyFor(object, ana, id)).toBe(missing ? "publish" : undefined);
    // Its owner decides about the Card.
    await runInDurableObject(stub(object), (instance) => instance.pruneReleases(Date.now() + 40 * DAY));
    expect(await inDb(object, (sql) => getCard(sql, id) !== null)).toBe(true);
  });

  /** A Card from before kitshn kept this state. */
  const older = async () => {
    const card = await made({ file: "app.apk" });
    await inDb(card.object, (sql) => sql.exec("DELETE FROM site_heads WHERE card_id=?", card.cardId));
    return card;
  };
  type Look = {
    releaseBucket(): unknown;
    noteEmptySite(cardId: string): Promise<void>;
  };
  const change = (sql: SqlStorage, cardId: string, fields: object) => {
    const { capabilities, ...rest } = getCard(sql, cardId)!;
    const { version, config, grantedBy } = capabilities["workload"]!;
    const workload = { version, grantedBy, config: { ...config, ...fields } };
    putCard(sql, { ...rest, capabilities: { workload } });
  };

  it("leaves an older Card alone while a release is on its way", async () => {
    const { object, cardId } = await older();
    const release = await next(object, ana, cardId, { "app.apk": "file" });
    await lookOnMap(object, cardId);
    expect(await release.finish()).toMatchObject({ ok: true });
  });

  it.each<[string, (sql: SqlStorage, cardId: string) => void]>([
    ["nothing", () => {}],
    [
      "a release",
      (sql, cardId) =>
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,plan) VALUES('first',?,'ana','one','digest','staging','{}')",
          cardId,
        ),
    ],
    ["another file name", (sql, cardId) => change(sql, cardId, { file: "other.apk" })],
    ["a move", (sql, cardId) => sql.exec("UPDATE cards SET place_id=NULL WHERE id=?", cardId)],
    ["its end", (sql, cardId) => deleteCard(sql, cardId)],
  ])("looks once for the file of an older Card, and %s comes meanwhile", async (what, come) => {
    const { object, cardId } = await older();
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      const kernel = instance as unknown as Look;
      const list = vi.fn(async () => {
        come(sql, cardId);
        return { objects: [] };
      });
      vi.spyOn(kernel, "releaseBucket").mockReturnValue({ list });
      await kernel.noteEmptySite(cardId);
      vi.restoreAllMocks();
      expect(list).toHaveBeenCalledTimes(1);
      expect(isEmptySite(sql, cardId)).toBe(what === "nothing");
    });
  });

  it("shows the title of an older Card while R2 does not answer", async () => {
    const { object, cardId } = await older();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub(object), (instance) => {
      const down = () => Promise.reject(new Error("R2 is down"));
      vi.spyOn(instance as unknown as Look, "releaseBucket").mockReturnValue({ list: down, get: down });
    });
    // The next look waits until the title is asked for again.
    for (let i = 0; i < 2; i++) await lookOnMap(object, cardId);
    const failed = `v3 look for a file of the Site ${cardId} failed`;
    expect(log.mock.calls.filter(([line]) => line === failed)).toHaveLength(1);
    vi.restoreAllMocks();
    expect(await emptyFor(object, ana, cardId)).toBeUndefined();
  });

  /** An approved page whose publisher stopped before the files. */
  async function stopped(duration = "once") {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const input = await draft({ "index.html": "one" });
    const { askId } = await op(object, agent, "card.create", input);
    await approve(object, askId, duration);
    const { cardId } = (await op(object, agent, "card.create", input)).data;
    const { requestId } = input.siteDrop;
    const deploy = { cardId, requestId, manifest: dropManifest(input.siteDrop) };
    const pass = (now: number) => runInDurableObject(stub(object), (instance) => instance.pruneReleases(now));
    /** A pass that looks at this Card, whether or not it is due. */
    const look = async (now: number) => {
      await inDb(object, (sql) => pruneAt(sql, cardId, 0));
      await pass(now);
    };
    const there = () => inDb(object, (sql) => getCard(sql, cardId) !== null);
    return { object, cardId: cardId as string, requestId, deploy, pass, look, there };
  }
  const decline = async (object: string, askId: string | undefined) =>
    expect(await op(object, ana, "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
  /** Other files: the publisher drops its first request and asks again. */
  async function again({ object, cardId, requestId }: Awaited<ReturnType<typeof stopped>>) {
    expect(await op(object, agent, "release.cancel", { requestId })).toMatchObject({ ok: true });
    const { reply } = await next(object, agent, cardId, { "index.html": "two" });
    expect(reply.askId).toBeTruthy();
    return reply.askId;
  }

  /** The day of the approval that made the page is over. */
  const expire = (object: string) =>
    inDb(object, (sql) => sql.exec("UPDATE asks SET expires_at=1 WHERE shape='card.create'"));

  it("goes with its approval, whatever happened to the next request", async () => {
    const page = await stopped();
    const { object, look, there } = page;
    await decline(object, await again(page));
    await look(Date.now());
    expect(await there()).toBe(true);
    await expire(object);
    await look(Date.now());
    expect(await there()).toBe(false);
  });

  it.each(["an older request of its publisher", "a recipe", "a recipe that first needs an address"])(
    "stays while %s waits for an answer",
    async (what) => {
      const page = await stopped();
      const { object, cardId, look, there } = page;
      if (what === "an older request of its publisher") await again(page);
      else {
        const manifest = { key: "notes", move: false, files: await filesOf({ "index.html": "new" }) };
        const input = { cardId, requestId: crypto.randomUUID(), manifest };
        if (what !== "a recipe") {
          // This one may change the page, so the request names the domain and not the page as its target.
          Object.assign(manifest, { hostnames: ["notes.example.com"] });
          const domain = { targetKind: "card", targetId: "zone-example_com", asks: "ana" } as const;
          await inDb(object, (sql) => {
            putWire(sql, wire("ask-second", { targetId: "team", who: "second" }));
            putWire(sql, wire("second-domain", { ...domain, who: "second", level: "use" }));
          });
        }
        const { askId } = await op(object, second, "release.deploy", input);
        const target = await inDb(object, (sql) =>
          sql.exec("SELECT target FROM asks WHERE id=?", askId!).one(),
        );
        expect(target).toEqual({ target: what === "a recipe" ? `card:${cardId}` : "card:zone-example_com" });
      }
      // The approval of the page is over, and its newest request is declined.
      await expire(object);
      await decline(object, (await next(object, agent, cardId, { "index.html": "three" })).reply.askId);
      await look(Date.now());
      expect(await there()).toBe(true);
      await look(Date.now() + DAY + 60_000);
      expect(await there()).toBe(false);
    },
  );

  it("goes when its approval expires, and Undo brings it back for good", async () => {
    const { object, cardId, deploy, pass, look, there } = await stopped();
    // The files are on their way, but never all arrive.
    expect(await op(object, agent, "release.deploy", deploy)).toMatchObject({ ok: true });
    await pass(Date.now() + DAY / 2);
    expect(await there()).toBe(true);
    for (const minute of [1, 2, 3]) await pass(Date.now() + DAY + minute * 60_000);
    expect(await there()).toBe(false);
    const change = await inDb(object, (sql) =>
      sql.exec("SELECT id, member, summary FROM changes ORDER BY id DESC LIMIT 1").one(),
    );
    expect(change).toMatchObject({ member: "agent", summary: `card.delete report ${cardId}` });
    expect(await op(object, ana, "change.undo", { changeId: `${change["id"] as number}` })).toMatchObject({
      ok: true,
    });
    await look(Date.now() + 3 * DAY);
    expect(await there()).toBe(true);
    await decline(object, (await next(object, second, cardId, { "index.html": "two" })).reply.askId);
    await look(Date.now() + 3 * DAY);
    expect(await there()).toBe(true);
  });

  it("stays while an approval, a publisher or somebody's change needs it", async () => {
    const day = await stopped("24h");
    await day.look(Date.now() + DAY / 2);
    expect(await day.there()).toBe(true);

    for (const change of [{ notes: "For the board" }, { name: "Board report" }]) {
      const changed = await stopped();
      const { cardId } = changed;
      expect(await op(changed.object, ana, "card.set_data", { cardId, ...change })).toMatchObject({
        ok: true,
      });
      await changed.look(Date.now() + 2 * DAY);
      expect(await changed.there()).toBe(true);
    }

    const moved = await stopped();
    await inDb(moved.object, (sql) => sql.exec("UPDATE cards SET place_id=NULL WHERE id=?", moved.cardId));
    await moved.look(Date.now() + 2 * DAY);
    expect(await moved.there()).toBe(true);

    // Nobody had to approve this one, so its publisher can go on at any time.
    const own = await seed();
    await runInDurableObject(stub(own), (instance) => instance.stopReconciler());
    const { cardId } = (await op(own, ana, "card.create", await draft({ "index.html": "one" }))).data;
    await decline(own, (await next(own, second, cardId, { "index.html": "two" })).reply.askId);
    await inDb(own, (sql) => pruneAt(sql, cardId, 0));
    await runInDurableObject(stub(own), (instance) => instance.pruneReleases(Date.now() + 40 * DAY));
    expect(await inDb(own, (sql) => getCard(sql, cardId) !== null)).toBe(true);
  });

  it("never takes a Card that nobody published to, or a page that was live", async () => {
    const empty = await made();
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => instance.stopReconciler());
    const live = { object, cardId: (await first(object)).cardId };
    for (const { object, cardId } of [empty, live]) {
      await inDb(object, (sql) => pruneAt(sql, cardId, 0));
      await runInDurableObject(stub(object), (instance) => instance.pruneReleases(Date.now() + 40 * DAY));
      expect(await inDb(object, (sql) => getCard(sql, cardId) !== null)).toBe(true);
    }
  });
});

describe("a Pause", () => {
  const pauseAndResume = async (object: string) => {
    for (const paused of [true, false])
      expect(await op(object, ana, "pause.set", { paused })).toMatchObject({ ok: true });
  };
  it.each(["once", "24h"])("an approval of a new page (%s) that nobody used ends", async (duration) => {
    const object = await seed();
    const input = await draft({ "index.html": "one" });
    const { askId } = await op(object, agent, "card.create", input);
    expect(await approve(object, askId, duration)).toMatchObject({ ok: true });
    await pauseAndResume(object);
    const after = await op(object, agent, "card.create", input);
    // The map goes on with the files that it has: nothing is left to wait for, and the same call asks.
    const { requestId } = input.siteDrop;
    expect(after).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(after.askId).not.toBe(askId);
    await op(object, ana, "pause.set", { paused: true });
    const during = await op(object, agent, "release.inspect", { requestId });
    expect(during.data[0]).toMatchObject({ state: "create", askId: null });
    await op(object, ana, "pause.set", { paused: false });
    const [row] = (await op(object, agent, "release.inspect", { requestId })).data;
    expect(row).toMatchObject({ state: "create", askId: null, draft: expect.anything() });
  });
  it("an approval for a day that a version used already goes on, until a lockdown", async () => {
    const object = await seed();
    const { cardId } = await first(object, "24h");
    const version = async (text: string) => (await next(object, agent, cardId, { "index.html": text })).reply;
    await pauseAndResume(object);
    expect(await version("two")).toMatchObject({ ok: true });
    await op(object, ana, "pause.set", { paused: true, lockdown: true });
    await op(object, ana, "pause.set", { paused: false });
    expect(await version("three")).toMatchObject({ ok: false, askId: expect.any(String) });
  });
  it("an open request for a new page ends, and the same call asks anew", async () => {
    const object = await seed();
    const input = await draft({ "index.html": "one" });
    const { askId } = await op(object, agent, "card.create", input);
    await pauseAndResume(object);
    const after = await op(object, agent, "card.create", input);
    expect(after).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(after.askId).not.toBe(askId);
  });
  it("a page that waits for its first files when a Pause comes goes live after Resume", async () => {
    const object = await seed();
    const files = { "index.html": "one" };
    const input = await draft(files);
    const { askId } = await op(object, agent, "card.create", input);
    expect(await approve(object, askId)).toMatchObject({ ok: true });
    const { cardId } = (await op(object, agent, "card.create", input)).data;
    const manifest = dropManifest(input.siteDrop);
    const start = () =>
      op(object, agent, "release.deploy", { cardId, requestId: input.siteDrop.requestId, manifest });
    expect(await start()).toMatchObject({ ok: true });
    await pauseAndResume(object);
    const staged = await start();
    expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
    expect(await send(object, agent, cardId, staged.data, files, manifest)).toMatchObject({ ok: true });
  });
});

describe("new versions of a page, and a Pause", () => {
  const cycle = async (object: string) => {
    for (const paused of [true, false])
      expect(await op(object, ana, "pause.set", { paused })).toMatchObject({ ok: true });
  };
  /** A live page, and a day approval of new versions that came with the second one. */
  async function versions(object: string) {
    const { cardId } = await first(object);
    const update = await next(object, agent, cardId, { "index.html": "two" });
    const { askId } = update.reply;
    expect(await approve(object, askId, "24h")).toMatchObject({ ok: true });
    return { cardId, update, askId };
  }
  it("a day approval of new versions that a version already used goes on", async () => {
    const object = await seed();
    const { cardId, update } = await versions(object);
    const live = await update.finish((await update.deploy()).data);
    expect(live.data.page.version).toBe(2);
    await cycle(object);
    const third = await next(object, agent, cardId, { "index.html": "three" });
    expect(third.reply).toMatchObject({ ok: true, data: { state: "staging" } });
  });
  it("a version that started on a day approval goes live after a Pause", async () => {
    const object = await seed();
    const { update } = await versions(object);
    const staged = await update.deploy();
    expect(staged).toMatchObject({ ok: true, data: { state: "staging" } });
    await cycle(object);
    expect(await update.finish(staged.data)).toMatchObject({ ok: true });
  });
  it("a day approval that nobody used ends, also after the time of its request", async () => {
    const object = await seed();
    const { update, askId } = await versions(object);
    // Approved shortly before the request was a day old, so the day goes on after that.
    await inDb(object, (sql) => sql.exec("UPDATE asks SET expires_at=? WHERE id=?", Date.now() - 1, askId!));
    await cycle(object);
    expect((await update.deploy()).ok).toBe(false);
  });
});
