// Issue #672: a release is the one way to put files online. These cards got their files before that. Each stays online at
// its address, takes its next version as a release, and can be moved, deleted and brought back.
import { runInDurableObject } from "cloudflare:test";
import { PLACE_EDGE_ID, PRIVATE_ROOM_ID, dropManifest } from "@kitshn/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCard, putCard, putRoom } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import { createSiteCache, serveHost, type V3Env } from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { dev, kernel, made, op, v3Env, wire } from "./worker.ts";

beforeEach(async () => {
  stubAccessCerts();
  await inDb(libraryTables);
});

const bucket = v3Env.BUCKET!;
const env: V3Env = {
  ...v3Env,
  ASSETS: { fetch: async (input: Request) => new Response(new URL(input.url).pathname) } as Fetcher,
};
const inDb = <T>(run: (sql: SqlStorage) => T) =>
  runInDurableObject(kernel(), (_, state) => run(state.storage.sql));

interface Old {
  readonly workload: Record<string, unknown>;
  /** What R2 holds: key, bytes, type. */
  readonly objects: readonly (readonly [string, string, string])[];
  readonly rows?: (sql: SqlStorage, id: string) => void;
  /** What visitors open, and what they get. */
  readonly online: Readonly<Record<string, readonly [string, string]>>;
  /** The files of the next version, and what the first address answers then. */
  readonly next: Readonly<Record<string, string>>;
}
const PAGE_ID = "abcdefghjkmnpqrstuvw";
const FILE_ID = "bcdefghjkmnpqrstuvwx";
/** The tables of kitshn 2, which a new installation does not have. They exist before the first request here. */
const libraryTables = (sql: SqlStorage) => {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS library (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
      file_name TEXT, thread TEXT, machine TEXT, size INTEGER NOT NULL, content_type TEXT NOT NULL,
      created_at INTEGER NOT NULL, current_slot INTEGER NOT NULL DEFAULT 0, source TEXT UNIQUE)`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS library_addresses (kind TEXT NOT NULL, name TEXT NOT NULL, item_id TEXT NOT NULL,
      PRIMARY KEY (kind, name))`,
  );
};
const imported = (
  sql: SqlStorage,
  id: string,
  kind: string,
  file: string | null,
  type: string,
  slot: number,
) => {
  sql.exec(
    "INSERT OR REPLACE INTO library(id,kind,title,file_name,size,content_type,created_at,current_slot) VALUES(?,?,?,?,1,?,0,?)",
    id,
    kind,
    id,
    file,
    type,
    slot,
  );
  sql.exec("INSERT OR REPLACE INTO library_addresses VALUES(?,?,?)", kind, `friendly-${kind}`, id);
};

/** One card of each kind that `files.publish` or kitshn 2 left behind. */
const OLD: Readonly<Record<string, Old>> = {
  "a site of several files": {
    workload: { hostname: "folder.example.com" },
    objects: [
      ["index.html", "<h1>old</h1>", "text/html"],
      ["a/menu.css", "old{}", "text/css"],
    ],
    online: {
      "https://folder.example.com/": ["<h1>old</h1>", "text/html"],
      "https://folder.example.com/a/menu.css": ["old{}", "text/css"],
    },
    next: { "index.html": "new", "a/menu.css": "new{}" },
  },
  "a card of one file": {
    workload: { hostname: "single.example.com", file: "menu.pdf" },
    objects: [["menu.pdf", "old", "application/pdf"]],
    online: { "https://single.example.com/menu.pdf": ["old", "application/pdf"] },
    next: { "menu.pdf": "new" },
  },
  "a file whose first upload was verified": {
    workload: { hostname: "pointer.example.com", file: "notes.txt" },
    // The object at the plain key is not what the row names, so serving it would be wrong.
    objects: [
      ["site-files/$/verified", "old", "text/plain"],
      ["notes.txt", "stale", "text/plain"],
    ],
    rows: (sql, id) =>
      sql.exec(
        "INSERT INTO site_file_publications(card_id,revision,active,logical_key) VALUES(?,1,?,?)",
        id,
        `site-files/${id}/verified`,
        `files/${id}/notes.txt`,
      ),
    online: { "https://pointer.example.com/notes.txt": ["old", "text/plain"] },
    next: { "notes.txt": "new" },
  },
  "an imported file in its second slot": {
    workload: { hostname: "imported.example.com", file: "plan.txt" },
    objects: [
      ["plan.txt", "older", "text/plain"],
      ["plan.txt.1", "old", "text/plain"],
    ],
    rows: (sql, id) => imported(sql, id, "file", "plan.txt", "text/plain", 1),
    online: {
      "https://files.example.com/friendly-file/plan.txt": ["old", "text/plain"],
      "https://imported.example.com/plan.txt": ["old", "text/plain"],
    },
    next: { "plan.txt": "new" },
  },
  "an imported page": {
    workload: {},
    objects: [["pages/$.html", "<h1>old</h1>", "text/html"]],
    rows: (sql, id) => imported(sql, id, "page", null, "text/html", 0),
    online: { "https://pages.example.com/friendly-page": ["<h1>old</h1>", "text/html"] },
    next: { "index.html": "new" },
  },
};

/** What R2 still holds of the first uploads that had a key of their own. */
const firstUploads = async (id: string) => (await bucket.list({ prefix: `site-files/${id}/` })).objects;

const visit = async (url: string) => {
  // Each visit starts without the five seconds that a Worker remembers an address.
  const response = await serveHost(new Request(url), env, kernel(), undefined, createSiteCache());
  return {
    status: response.status,
    body: await response.text(),
    type: response.headers.get("content-type")?.split(";")[0],
  };
};
/** A changed answer reaches the copies of the public pages a moment later. */
const soon = (url: string, answer: object) =>
  vi.waitFor(async () => expect(await visit(url), url).toMatchObject(answer), {
    timeout: 5000,
    interval: 20,
  });
const online = async ({ online: pages }: Old) => {
  for (const [url, [body, type]] of Object.entries(pages)) await soon(url, { status: 200, body, type });
};
const offline = async ({ online: pages }: Old) => {
  for (const url of Object.keys(pages)) await soon(url, { status: expect.toSatisfy((code) => code !== 200) });
};

let count = 0;
/** Puts one old card into its own Room, public by a Wire on the card. */
async function world(kind: string) {
  const old = OLD[kind]!;
  await dev("/api/state");
  const id =
    { "an imported page": PAGE_ID, "an imported file in its second slot": FILE_ID }[kind] ?? `old-${++count}`;
  const hosts = "hostname" in old.workload ? [old.workload["hostname"] as string] : [];
  await inDb((sql) => {
    // The tests of one kind share its address, so the card of the test before goes first.
    for (const { id: earlier } of sql
      .exec<{ id: string }>(
        "SELECT card_id AS id FROM card_capabilities WHERE config LIKE ?",
        `%"${hosts[0] ?? PAGE_ID}"%`,
      )
      .toArray())
      sql.exec("DELETE FROM cards WHERE id=?", earlier);
    for (const table of ["site_heads", "site_releases", "site_file_publications"])
      sql.exec(`DELETE FROM ${table} WHERE card_id=?`, id);
    putRoom(sql, { id: "old", parentRoomId: null, name: "Old" });
    putRoom(sql, { id: "other", parentRoomId: null, name: "Other" });
    const workload = { driver: "site", ...old.workload };
    putCard(sql, card(id, { roomId: "old", placeId: PLACE_EDGE_ID, capabilities: { workload } }));
    old.rows?.(sql, id);
  });
  for (const [path, body, contentType] of old.objects)
    await bucket.put(path.includes("$") ? path.replace("$", id) : `files/${id}/${path}`, body, {
      httpMetadata: { contentType },
    });
  const wireId = await wire(id, "everyone", "view");
  return { ...old, id, wireId };
}

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
const TYPES: Record<string, string> = {
  html: "text/html",
  css: "text/css",
  pdf: "application/pdf",
  txt: "text/plain",
};
const filesOf = (files: Readonly<Record<string, string>>) =>
  Promise.all(
    Object.entries(files)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(async ([path, text]) => ({
        path,
        contentType: TYPES[path.split(".").at(-1)!]!,
        sha256: await sha256(text),
      })),
  );
const raw = (name: string, input: unknown, body: string) =>
  dev("/op/" + name, {
    method: "POST",
    headers: { [INPUT_HEADER]: JSON.stringify(input), "content-length": String(body.length) },
    body,
  });
/** What the map and `kitshn publish --to` do: a release that keeps the addresses. */
async function publish(cardId: string, files: Readonly<Record<string, string>>) {
  const manifest = { key: "site", move: false, files: await filesOf(files) };
  const revision = await made(
    "release.deploy",
    { cardId, requestId: crypto.randomUUID(), manifest },
    "revision",
  );
  for (const [path, text] of Object.entries(files))
    expect(await (await raw("release.upload", { cardId, revision, path }, text)).json()).toMatchObject({
      ok: true,
    });
  expect(await op("release.activate", { cardId, revision, manifest })).toMatchObject({ ok: true });
  return revision;
}
const state = async () =>
  (await (await dev("/api/state")).json()) as {
    emptySites: string[];
    siteReleases: Record<string, { active: string | null; page: boolean }>;
  };

describe.each(Object.keys(OLD))("%s", (kind) => {
  it("stays online with its content and type, and its card claims neither a release nor a missing file", async () => {
    const old = await world(kind);
    await online(old);
    const { emptySites, siteReleases } = await state();
    expect(emptySites).not.toContain(old.id);
    expect(siteReleases).not.toHaveProperty(old.id);
    // Its audience stays the one of its Wires.
    expect(await op("wire.delete", { wireId: old.wireId })).toMatchObject({ ok: true });
    await offline(old);
  });

  it("takes its next version as a release at the same address, and the version after that", async () => {
    const old = await world(kind);
    const revision = await publish(old.id, old.next);
    for (const [url, [, type]] of Object.entries(old.online)) {
      const text = url.endsWith(".css") ? "new{}" : "new";
      await soon(url, { status: 200, body: text, type });
    }
    expect((await state()).siteReleases[old.id]).toMatchObject({ active: revision, page: true });
    const [first] = Object.keys(old.next);
    await publish(old.id, { ...old.next, [first!]: "newer" });
    const changed = Object.keys(old.online)[0]!;
    await soon(changed, { status: 200, body: "newer" });
    // A way back is a release of the files before.
    await publish(old.id, old.next);
    await soon(changed, { status: 200, body: "new" });
  });

  it("comes back with its first release, not with the files from before it", async () => {
    const old = await world(kind);
    await publish(old.id, old.next);
    const [url, text] = [Object.keys(old.online)[0]!, "new"];
    await soon(url, { status: 200, body: text });
    const changeId = await made("card.delete", { cardId: old.id }, "changeId");
    await offline(old);
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    await soon(url, { status: 200, body: text });
    for (const each of Object.keys(old.online)) expect((await visit(each)).body).toMatch(/^new/);
  });

  it("stays online in another Room", async () => {
    const old = await world(kind);
    expect(await op("card.move", { cardId: old.id, toRoomId: "other" })).toMatchObject({ ok: true });
    await online(old);
  });

  it("goes offline when somebody deletes it, comes back with Undo, and stays gone after its time", async () => {
    const old = await world(kind);
    const remove = () => made("card.delete", { cardId: old.id }, "changeId");
    const changeId = await remove();
    await offline(old);
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    await online(old);
    await remove();
    // The alarm closes the public copy first. Until then the clean-up leaves the card alone.
    await vi.waitFor(
      async () => {
        const purged = await runInDurableObject(kernel(), async (instance) => {
          await instance.alarm();
          return instance.purgeDeletedSites(Date.now() + 366 * 24 * 60 * 60 * 1000);
        });
        expect(purged).toContain(old.id);
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(await inDb((sql) => getCard(sql, old.id))).toBeNull();
    await offline(old);
    expect(await firstUploads(old.id)).toEqual([]);
  });

  it("goes offline with its files when somebody deletes them", async () => {
    const old = await world(kind);
    const answer = await op("files.delete", { cardId: old.id, path: null });
    // The object of an imported page is not below `files/`, so only deleting its card takes it offline.
    if (kind === "an imported page") return online(old);
    expect(answer).toMatchObject({ ok: true });
    await offline(old);
    expect(await firstUploads(old.id)).toEqual([]);
  });
});

it("keeps the address of a Site that nobody filled yet, says so on its card, and fills it with a release", async () => {
  await dev("/api/state");
  const hostname = "unfilled.example.com";
  const id = await made(
    "card.create",
    {
      name: "site",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname } },
    },
    "cardId",
  );
  await wire(id, "everyone", "view");
  expect((await state()).emptySites).toContain(id);
  expect((await visit(`https://${hostname}/`)).status).not.toBe(200);
  await inDb((sql) => putRoom(sql, { id: "other", parentRoomId: null, name: "Other" }));
  expect(await op("card.move", { cardId: id, toRoomId: "other" })).toMatchObject({ ok: true });
  expect((await state()).emptySites).toContain(id);
  await publish(id, { "index.html": "first" });
  await soon(`https://${hostname}/`, { status: 200, body: "first" });
  expect((await state()).emptySites).not.toContain(id);
});

it("tells the map which Sites hold files that somebody put there, also before versions had a number", async () => {
  await dev("/api/state");
  const files = await filesOf({ "index.html": "one" });
  const siteDrop = { requestId: crypto.randomUUID(), source: "html" as const, hostname: null, files };
  const workload = { driver: "site", hostname: null, name: "lunch" };
  const input = {
    name: "lunch",
    roomId: PRIVATE_ROOM_ID,
    placeId: null,
    capabilities: { workload },
    siteDrop,
  };
  const cardId = await made("card.create", input, "cardId");
  const manifest = dropManifest(siteDrop);
  await made("release.deploy", { cardId, requestId: siteDrop.requestId, manifest }, "revision");
  await inDb((sql) =>
    sql.exec("UPDATE site_releases SET plan=json_remove(plan,'$.page') WHERE card_id=?", cardId),
  );
  expect((await state()).siteReleases[cardId]).toMatchObject({ page: true });
  await inDb((sql) => sql.exec("DELETE FROM site_drops WHERE card_id=?", cardId));
  expect((await state()).siteReleases[cardId]).toMatchObject({ page: false });
});

describe("files.publish", () => {
  it("answers an older client with the command to use, and stores nothing", async () => {
    const { id } = await world("a card of one file");
    const input = { cardId: id, path: null, contentType: "text/plain" };
    const answer = await raw("files.publish", input, "changed");
    expect(answer.status).toBe(404);
    expect(await answer.json()).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(`kitshn publish <file or folder> --to`) },
    });
    expect(await op("state.file_destination", { _passive: true, cardId: id })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("kitshn publish") },
    });
    expect((await visit("https://single.example.com/menu.pdf")).body).toBe("old");
  });
});
