// A page that somebody drops on the map, where its share needs approvals: one request makes the page and brings its first
// files, whether it asks one person or several.
import { approvalDecision, dropManifest, type SiteDrop } from "@kitshn/core";
import { describe, expect } from "vitest";
import { getCard } from "../src/v3/db/store.ts";
import { manifestOf } from "./site.ts";
import { type Fixture, FILES, HOUR, TWO, approval, scenario } from "./two-approvals.ts";

const WAYS = { "one approver": [approval("owner")], several: TWO } as const;
const drop = async (requestId = crypto.randomUUID(), hostname: string | null = null) => {
  const { files } = await manifestOf(FILES, { hostnames: [] });
  const siteDrop = { requestId, source: "folder", hostname, files } as unknown as SiteDrop;
  const workload = { driver: "site", hostname: null, name: "Notes" };
  return {
    requestId,
    create: { name: "Notes", roomId: "garden", placeId: null, capabilities: { workload }, siteDrop },
    manifest: dropManifest(siteDrop),
  };
};
type Drop = Awaited<ReturnType<typeof drop>>;
const create = (f: Fixture, { create }: Drop, who = "bot") => f.op(who, "card.create", create);
const deploy = (f: Fixture, { requestId, manifest }: Drop, cardId: string, who = "bot") =>
  f.op(who, "release.deploy", { cardId, requestId, manifest });
const state = async (f: Fixture, { requestId }: Drop) =>
  (await f.op("bot", "release.inspect", { requestId })).data.map((each: { state: string }) => each.state);
const files = async (f: Fixture, page: Drop, cardId: string) => {
  const { data } = await deploy(f, page, cardId);
  for (const [path, body] of Object.entries(FILES))
    expect(
      await f.op("bot", "release.upload", { cardId, revision: data.revision, path }, body),
    ).toMatchObject({ ok: true });
  return f.op("bot", "release.activate", { cardId, revision: data.revision, manifest: page.manifest });
};

for (const [way, requirements] of Object.entries(WAYS))
  describe(way, () => {
    const setUp = (f: Fixture) => {
      f.share(requirements);
      f.changed();
    };
    scenario("asks one time for the page and its first files", async (f) => {
      setUp(f);
      const page = await drop();
      const asked = await create(f, page);
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
      // The same drop finds its request, and nothing is on the map yet.
      expect((await create(f, page)).askId).toBe(asked.askId);
      expect(await state(f, page)).toEqual(["create"]);
      // As the map asks before it goes on.
      const decision = async () => {
        const { data } = await f.op("bot", "ask.read", { askId: asked.askId });
        return approvalDecision(data, asked.askId!, "card.create");
      };
      expect(await decision()).toBe("pending");
      const { effects } = (await f.view("owner", asked.askId!))!;
      expect(effects.join("\n")).toContain("New page Notes in Garden.");
      expect(effects.join("\n")).toContain("index.html");
      await f.everybody(asked.askId);
      expect(await decision()).toBe("retryExact");
      const made = await create(f, page);
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
      const { cardId } = made.data;
      // The map waits for a request that it reads here, and this one is over.
      const [seen] = (await f.op("bot", "release.inspect", { requestId: page.requestId })).data;
      expect(seen).toMatchObject({ cardId, state: "deploy", askId: null });
      const live = await files(f, page, cardId);
      expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
      expect(f.requests()).toEqual(["consumed"]);
    });
    scenario("covers no other files, and no next version", async (f) => {
      setUp(f);
      const page = await drop();
      await f.everybody((await create(f, page)).askId);
      const { cardId } = (await create(f, page)).data;
      const other = await manifestOf({ "index.html": "other" }, { hostnames: [] });
      const manifest = { ...page.manifest, files: other.files };
      expect((await deploy(f, { ...page, manifest } as Drop, cardId)).ok).toBe(false);
      expect(await files(f, page, cardId)).toMatchObject({ ok: true });
      const next = { ...page, requestId: crypto.randomUUID(), manifest } as Drop;
      expect(await deploy(f, next, cardId)).toMatchObject({ ok: false, askId: expect.any(String) });
    });
    for (const [why, change] of Object.entries({
      "the share goes": (f: Fixture) => f.unshare(),
      "kitshn pauses": (f: Fixture) => f.pause(true),
      "the Room opens to somebody else": (f: Fixture) => f.grant("garden", "kim", { level: "view" }),
    }))
      scenario(`brings no files after ${why}`, async (f) => {
        setUp(f);
        const page = await drop();
        await f.everybody((await create(f, page)).askId);
        const { cardId } = (await create(f, page)).data;
        change(f);
        f.changed();
        expect((await deploy(f, page, cardId)).ok).toBe(false);
      });
    scenario("makes nothing when the Room opens to somebody else before the yes is used", async (f) => {
      setUp(f);
      const page = await drop();
      await f.everybody((await create(f, page)).askId);
      f.grant("garden", "kim", { level: "view" });
      f.changed();
      expect((await create(f, page)).ok).toBe(false);
    });
    scenario("an approver lends the address, and it stays reserved for this page", async (f) => {
      setUp(f);
      const page = await drop(undefined, "notes.example.com");
      const asked = await create(f, page);
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
      const { rows, effects } = (await f.view("owner", asked.askId!))!;
      expect(rows.map(({ label }) => label).sort()).toEqual(way === "several" ? ["jo", "owner"] : ["owner"]);
      expect(effects.join("\n")).toMatch(/Address: \S*notes\.example\.com/);
      const other = await create(f, await drop(undefined, "notes.example.com"));
      expect(other).toMatchObject({ ok: false, error: { code: "refused" } });
      await f.everybody(asked.askId);
      const made = await create(f, page);
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
      const live = await files(f, page, made.data.cardId);
      expect(live, JSON.stringify(live)).toMatchObject({ ok: true });
    });
    scenario("other files in place of the first ones ask again", async (f) => {
      setUp(f);
      const page = await drop();
      await f.everybody((await create(f, page)).askId);
      const { cardId } = (await create(f, page)).data;
      const next = await drop();
      const { files: changed } = await manifestOf({ "index.html": "other" }, { hostnames: [] });
      const siteDrop = { ...next.create.siteDrop, files: changed } as SiteDrop;
      const revised = await f.op("bot", "release.revise", { requestId: page.requestId, siteDrop });
      expect(revised, JSON.stringify(revised)).toMatchObject({ ok: true });
      const other = { ...next, manifest: dropManifest(siteDrop) };
      expect((await deploy(f, page, cardId)).ok).toBe(false);
      const asked = await deploy(f, other, cardId);
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
      await f.everybody(asked.askId);
      expect(await deploy(f, other, cardId)).toMatchObject({ ok: true });
    });
    scenario("the map shows what became of it", async (f) => {
      setUp(f);
      const page = await drop(undefined, "notes.example.com");
      const { askId } = await create(f, page);
      const row = (await f.view("owner", askId!))!.rows.find(({ actions }) => actions.includes("deny"))!;
      const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "deny" };
      await f.identity("owner", "respond", { response });
      expect(await state(f, page)).toEqual(["denied"]);
      // Its address is free again.
      expect(await create(f, await drop(undefined, "notes.example.com"))).toMatchObject({
        askId: expect.any(String),
      });
      const late = await drop();
      await create(f, late);
      f.advance(25 * HOUR);
      expect(await state(f, late)).toEqual(["expired"]);
      const made = await drop();
      await f.everybody((await create(f, made)).askId);
      await create(f, made);
      expect(await state(f, made)).toEqual(["deploy"]);
      f.unshare();
      f.changed();
      expect(await state(f, made)).toEqual([]);
    });
    scenario("cancelling it takes the request back", async (f) => {
      setUp(f);
      const page = await drop();
      const { askId } = await create(f, page);
      expect(await f.op("bot", "release.cancel", { requestId: page.requestId })).toMatchObject({ ok: true });
      expect((await f.view("owner", askId!))?.state ?? "gone").not.toBe("pending");
      expect((await create(f, page)).ok).toBe(false);
    });
    scenario("a page without files within a day goes again", async (f) => {
      setUp(f);
      const page = await drop();
      await f.everybody((await create(f, page)).askId);
      const { cardId } = (await create(f, page)).data;
      f.advance(23 * HOUR);
      await f.done();
      expect(getCard(f.sql, cardId)).not.toBeNull();
      f.advance(2 * HOUR);
      await f.settle();
      expect(getCard(f.sql, cardId)).toBeNull();
    });
  });

scenario("a page that was asked for before combined approvals were on goes on in the old way", async (f) => {
  f.share([approval("owner")]);
  f.changed();
  f.flags.enabled = false;
  const page = await drop();
  const { askId, identityRequest } = await create(f, page);
  expect(identityRequest).toBeUndefined();
  f.flags.enabled = true;
  expect((await create(f, page)).askId).toBe(askId);
  const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("owner", "ask.answer", yes)).toMatchObject({ ok: true });
  const { cardId } = (await create(f, page)).data;
  expect(await files(f, page, cardId)).toMatchObject({ ok: true });
  expect(f.requests()).toEqual([]);
});

scenario(
  "whoever may see the request that holds an address reads where to deny it, and nobody else",
  async (f) => {
    f.share(TWO);
    for (const targetId of ["garden", "zone-example_com"]) {
      const on = { targetId, targetKind: targetId === "garden" ? "room" : "card" };
      f.grant(targetId, "kim", { ...on, id: "kim-" + targetId });
    }
    f.changed();
    const www = () => drop(undefined, "www.example.com");
    const { askId } = await create(f, await www());
    expect(askId).toBeDefined();
    const plain = "This Site address is already in use.";
    // Kim has the Room and the domain, and is no part of that request.
    expect((await create(f, await www(), "kim")).error).toEqual({ code: "refused", message: plain });
    const own = (await create(f, await www(), "owner")).error!;
    expect(own.message).toBe(
      `${plain} An open request holds it: https://home.example.com/ask/${askId}`,
    );
    const row = (await f.view("owner", askId!))!.rows.find(({ actions }) => actions.includes("deny"))!;
    const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "deny" };
    await f.identity("owner", "respond", { response });
    expect(await create(f, await www(), "owner")).toMatchObject({ ok: true });
  },
);
