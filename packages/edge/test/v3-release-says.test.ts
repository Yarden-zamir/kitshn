// Issue #782, part 2: whoever approves a release reads what changes compared with the app now, through the Worker.
import "./old-approvals.ts";
import { describe, expect, it } from "vitest";
import { getCard, putCard, putWire } from "../src/v3/db/store.ts";
import { withCapability } from "../src/v3/db/testkit.ts";
import { inDb, wire } from "./kernel.ts";
import { HOST, PAGE, agent, ana, asks, deploy, live, manifestOf, op, pageOf, seed } from "./site.ts";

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
      "Files: 1 changed",
      "Collection entries: whoever may open the app can now read an entry (before: whoever controls the app)",
      "Uploads: whoever may open the app can now read a file (before: whoever controls the app)",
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
      "Publishes 3 files.",
      `Address: ${HOST}`,
      expect.stringMatching(/^Collection notes: .* can read an entry\. .* can delete one\.$/),
      "An address without a file now shows the page index.html.",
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
