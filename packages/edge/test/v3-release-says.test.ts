// Issue #782, part 2: whoever approves a release reads what changes compared with the app now, through the Worker.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getCard, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import { withCapability } from "../src/v3/db/testkit.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";

type Identity = { verifier: string; externalId: string };
const ana = { verifier: "person", externalId: "ana@example.com" };
const agent = { verifier: "token", externalId: "thread-1" };
const HOST = "report.example.com";
type Files = Readonly<Record<string, string>>;

const call = (object: string, who: Identity, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }),
      },
    }),
    testEnv,
  );
const op = async (object: string, who: Identity, name: string, input: unknown, body?: string) =>
  (await (
    await call(object, who, `/op/${name}`, {
      method: "POST",
      body: body ?? JSON.stringify(input),
      ...(body === undefined ? {} : { headers: { "x-kitshn-input": JSON.stringify(input) } }),
    })
  ).json()) as {
    ok: boolean;
    data: { cardId: string; revision: string };
    askId?: string;
    error?: { message: string };
  };
const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
const manifestOf = async (files: Files, more: object = {}) => ({
  key: "report",
  move: false,
  hostnames: [HOST],
  files: await Promise.all(
    Object.entries(files)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(async ([path, text]) => ({ path, contentType: "text/html", sha256: await sha256(text) })),
  ),
  ...more,
});
type Manifest = Awaited<ReturnType<typeof manifestOf>>;

const PAGE: Files = { "index.html": "one", "old.html": "old", "style.css": "blue" };
/** ana owns kitshn and has the Site Report, with no version yet. The agent may ask her for anything in the Room Team. */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
    putMember(sql, { id: "ana", kind: "leaf", ...ana, body: { name: "Ana" } });
    putMember(sql, { id: "agent", kind: "leaf", ...agent, body: { name: "Agent" } });
    putWire(sql, wire("owner", {}));
    putWire(sql, wire("ask-agent", { targetId: "team", who: "agent", asks: "ana" }));
    syncZoneCards(sql, ["example.com"]);
  });
  await runInDurableObject(stub(object), (instance) => {
    instance.offlineZones = true;
  });
  const { data } = await op(object, ana, "card.create", {
    name: "Report",
    roomId: "team",
    placeId: null,
    capabilities: { workload: { driver: "site", hostname: HOST } },
  });
  return { object, cardId: data.cardId };
}
type Site = Awaited<ReturnType<typeof seed>>;
const deploy = (
  { object, cardId }: Site,
  who: Identity,
  manifest: Manifest,
  requestId = crypto.randomUUID(),
) => op(object, who, "release.deploy", { cardId, requestId, manifest });
/** Puts a version live as ana, who needs no approval. */
async function live(site: Site, files: Files, more: object = {}) {
  const manifest = await manifestOf(files, more);
  const staged = await deploy(site, ana, manifest);
  expect(staged).toMatchObject({ ok: true });
  const ref = { cardId: site.cardId, revision: staged.data.revision };
  for (const [path, text] of Object.entries(files))
    expect(await op(site.object, ana, "release.upload", { ...ref, path }, text)).toMatchObject({ ok: true });
  expect(await op(site.object, ana, "release.activate", { ...ref, manifest })).toMatchObject({ ok: true });
  return ref.revision;
}
async function pageOf({ object }: Site, askId: string | undefined) {
  expect(askId).toEqual(expect.any(String));
  const view = (await (await call(object, ana, `/api/asks/${askId}`)).json()) as AskView;
  const says = (detail: boolean) =>
    view.decision.lines.filter(({ kind }) => (kind === "detail") === detail).map(({ text }) => text);
  return { view, first: says(false), details: says(true) };
}
const asks = async (site: Site, files: Files, more: object = {}) =>
  pageOf(site, (await deploy(site, agent, await manifestOf(files, more))).askId);

const rules = (read: string) => ({ read, create: "use", update: "author", delete: "author" });
const shared = (read: string) => ({
  collections: { entries: { rules: rules(read) } },
  uploads: { enabled: true, read, create: "use", delete: "control" },
});

describe("the page of a release", () => {
  it("says that every visitor can now read the entries and the uploads, and who could before", async () => {
    const site = await seed();
    await live(site, PAGE, { active: shared("control") });
    const { view, first } = await asks(site, { ...PAGE, "index.html": "two" }, { active: shared("view") });
    expect(first).toEqual([
      "Collection entries: whoever may open the app can now read an entry (before: whoever controls the app)",
      "Uploads: whoever may open the app can now read a file (before: whoever controls the app)",
      "Files: 1 changed",
    ]);
    // The title names the app and its address. The IDs of the release stand in Details.
    expect(view.text).toBe(`release a new version of Report (${site.cardId}) at https://${HOST}`);
    expect(view.text.slice(view.spots![0]!.at, view.spots![0]!.at + view.spots![0]!.length)).toBe(
      `Report (${site.cardId})`,
    );
    expect(view.decision.headline).toBeNull();
  });

  it("needs one line on the first screen when only files change", async () => {
    const site = await seed();
    await live(site, PAGE, { active: shared("control") });
    const { first, details } = await asks(site, {
      "index.html": "two",
      "new.html": "new",
      "style.css": "blue",
    });
    expect(first).toEqual([
      "Only files change: 1 new, 1 changed, 1 gone. What the app does and who can open it stay the same.",
    ]);
    expect(details).toEqual(
      expect.arrayContaining([
        "New files: new.html",
        "Changed files: index.html",
        "Files that go: old.html",
        `Stays as it is: the collections entries; the uploads; the address ${HOST}; 1 other file; where it runs, on kitshn itself`,
        expect.stringMatching(/^Checksum of the files: [0-9a-f]{64}$/),
      ]),
    );
  });

  it("gives one line to one changed collection among thirty", async () => {
    const site = await seed();
    const all = Object.fromEntries(
      Array.from({ length: 30 }, (_, at) => [`list_${at}`, { rules: rules("control") }]),
    );
    const active = { collections: { ...all, list_7: { rules: rules("view") } } };
    await live(site, PAGE, { active: { collections: all } });
    const line =
      "Collection list_7: whoever may open the app can now read an entry (before: whoever controls the app)";
    expect((await asks(site, PAGE, { active })).first).toEqual([line]);
  });

  it("names who a button needs and what a query reads, and says that everybody can open the app", async () => {
    const site = await seed();
    const { data } = await op(site.object, ana, "card.create", {
      name: "Board",
      capabilities: {},
      roomId: "team",
      placeId: null,
    });
    const board = data.cardId;
    await inDb(site.object, (sql) =>
      putWire(
        sql,
        wire("open", { targetKind: "card", targetId: site.cardId, who: "everyone", level: "view" }),
      ),
    );
    const active = (columns: string) => ({
      ops: { status: { cardId: board, op: "site.kv_set", level: "control" } },
      queries: { newest: { sql: `SELECT ${columns} FROM rows` } },
    });
    await live(site, PAGE, { active: active("id") });
    const open = "Anyone on the internet can open this app. Everyone may view it.";
    // The same release from somebody else.
    const button = "Button status: works only while Agent may do it too (before: Ana)";
    expect((await asks(site, PAGE, { active: active("id") })).first).toEqual([button, open]);
    expect((await asks(site, PAGE, { active: active("id, created_by") })).first).toEqual([
      button,
      'Query newest: it now runs the SQL: "SELECT id, created_by FROM rows" (before: "SELECT id FROM rows")',
      open,
    ]);
  });

  it("says that a page of one file no longer shows it at each address", async () => {
    const site = await seed();
    const only = { "report.html": "one" };
    await live(site, only, { key: "site", hostnames: undefined });
    expect((await asks(site, only)).first).toEqual([
      'An address without a file now shows "Not found" (before: the page report.html).',
    ]);
  });

  it("says everything once for a first version", async () => {
    const site = await seed();
    const { view, first } = await asks(site, PAGE, { active: { collections: { notes: {} } }, spa: true });
    expect(view.text).toBe(`publish Report (${site.cardId}) at https://${HOST}`);
    expect(first).toEqual([
      expect.stringMatching(/^Collection notes: .* can read an entry\. .* can delete one\.$/),
      `Address: ${HOST}`,
      "An address without a file now shows the page index.html.",
      "Publishes 3 files.",
    ]);
  });

  it("cannot compare files that kitshn does not know, and says so", async () => {
    const site = await seed();
    await live(site, PAGE, { active: shared("control") });
    // A version from before kitshn kept the files of the live one.
    await inDb(site.object, (sql) => sql.exec("UPDATE site_releases SET files=NULL"));
    expect((await asks(site, { "index.html": "two" })).first).toEqual([
      "Replaces all files with 1 file. kitshn does not know the files from before, so it cannot say which ones change.",
      "What the app does and who can open it stay the same.",
    ]);
  });

  it("keeps the files of the live version only", async () => {
    const site = await seed();
    const old = await live(site, PAGE, { active: shared("control") });
    const now = await live(site, { "index.html": "two" });
    const known = await inDb(site.object, (sql) =>
      sql.exec("SELECT revision FROM site_releases WHERE files IS NOT NULL").toArray(),
    );
    expect(known).toEqual([{ revision: now }]);
    expect(now).not.toBe(old);
  });

  it("ends its approval when the app is another one by then, so what stays is what the page said", async () => {
    const approved = async () => {
      const site = await seed();
      await live(site, PAGE, { active: shared("control") });
      const manifest = await manifestOf({ "index.html": "two" });
      const { askId } = await deploy(site, agent, manifest, "run-1");
      expect((await pageOf(site, askId)).first[0]).toMatch(/^Only files change/);
      const answer = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await op(site.object, ana, "ask.answer", { askId, ...answer })).toMatchObject({ ok: true });
      return { site, askId, again: () => deploy(site, agent, manifest, "run-1") };
    };
    // The same app: the release runs on the approval.
    const same = await approved();
    expect(await same.again()).toMatchObject({ ok: true, data: { revision: expect.any(String) } });
    // Somebody opens the entries to every visitor meanwhile.
    const opened = await approved();
    await inDb(opened.site.object, (sql) =>
      putCard(sql, withCapability(getCard(sql, opened.site.cardId)!, "data", shared("view"))),
    );
    const { askId } = await opened.again();
    expect(askId).not.toBe(opened.askId);
    expect((await pageOf(opened.site, askId)).details.join()).toContain(
      "Stays as it is: the collections entries",
    );
    // Another version goes live meanwhile, so other files change than the page said.
    const newer = await approved();
    await live(newer.site, { "index.html": "one", "new.html": "new" });
    const next = await newer.again();
    expect(next.askId).not.toBe(newer.askId);
    expect((await pageOf(newer.site, next.askId)).first.join()).toContain("1 changed, 1 gone");
  });
});
