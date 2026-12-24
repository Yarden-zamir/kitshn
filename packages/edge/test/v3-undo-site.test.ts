import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID, type CardId } from "@kitshn/core";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPluginKv } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { routeEvidence } from "../src/v3/kernel/release-store.ts";
import { DELETED_SITES_KIND, SITE_RETENTION_MS } from "../src/v3/kernel/site-retention.ts";
import { HOST_TTL_MS } from "../src/v3/public-page.ts";
import worker from "../src/v3/worker.ts";
import { stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { dev, kernel, made, op, v3Env, wire } from "./worker.ts";

/** Undo of a deleted Site (#820), through the production Worker, its kernel and real R2. */

let now = 0;
beforeEach(() => {
  stubAccessCerts();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

const sql = <T>(run: (sql: SqlStorage) => T) =>
  runInDurableObject(kernel(), (_, state) => run(state.storage.sql));

/** The alarm brings the public copies up to date, and no Worker remembers an older answer. */
async function seen() {
  await runAlarm(kernel());
  now += HOST_TTL_MS;
}

async function site(name: string) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const card = {
    name: "site",
    roomId: PRIVATE_ROOM_ID,
    placeId: null,
    capabilities: { workload: { driver: "site", hostname: host } },
  };
  const cardId = await made("card.create", card, "cardId");
  await wire(cardId, "everyone", "view");
  let count = 0;
  const release = async (files: Record<string, string>, settings: object = {}) => {
    const list = Object.entries(files)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, text]) => ({
        path,
        contentType: path.endsWith(".html") ? "text/html" : "application/octet-stream",
        sha256: createHash("sha256").update(text).digest("hex"),
      }));
    const manifest = { key: "site", move: false, ...settings, files: list };
    const input = { cardId, requestId: `${name}-${++count}`, manifest };
    const revision = await made("release.deploy", input, "revision");
    for (const [path, body] of Object.entries(files)) {
      const headers = {
        "x-kitshn-input": JSON.stringify({ cardId, revision, path }),
        "content-type": "application/octet-stream",
      };
      const sent = await dev("/op/release.upload", { method: "POST", headers, body });
      expect(sent.status).toBe(200);
    }
    expect(await op("release.activate", { cardId, revision, manifest })).toMatchObject({ ok: true });
    await seen();
    return revision;
  };
  const load = async (path: string) => {
    const headers = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const request = new Request(`https://${host}${path}`, { headers, redirect: "manual" });
    const response = await worker.fetch(request, v3Env);
    const { status } = response;
    const named = ["location", "content-disposition", "cache-control", "content-type", "x-kitshn-release"];
    const sent = Object.fromEntries(named.map((each) => [each, response.headers.get(each)]));
    return { status, text: await response.text(), ...sent };
  };
  const remove = async () => {
    const changeId = await made("card.delete", { cardId }, "changeId");
    await seen();
    return changeId;
  };
  const undo = async (changeId: string) => {
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    await seen();
  };
  return { cardId, release, load, remove, undo };
}

const app = {
  "index.html": "start",
  "app.txt": "app",
  _headers: "/app.txt\n  Content-Disposition: attachment\n  Cache-Control: public, max-age=60",
  _redirects: "/old/* /new/:splat 301",
};

it("serves a page of one file again after Undo", async () => {
  const { release, load, remove, undo } = await site("undo-file");
  await release({ "report.pdf": "report" });
  const before = await load("/");
  expect(before).toMatchObject({ status: 200, text: "report" });
  await undo(await remove());
  expect(await load("/")).toEqual(before);
});

it("serves the start page of an spa app below it again after Undo", async () => {
  const { release, load, remove, undo } = await site("undo-spa");
  await release(app, { spa: true });
  const before = await load("/deep/link");
  expect(before).toMatchObject({ status: 200, text: "start" });
  await undo(await remove());
  expect(await load("/deep/link")).toEqual(before);
});

it("applies _headers and _redirects again after Undo", async () => {
  const { release, load, remove, undo } = await site("undo-rules");
  await release(app);
  const answers = async () => [await load("/old/a"), await load("/app.txt")];
  const before = await answers();
  expect(before).toMatchObject([
    { status: 301, location: "/new/a" },
    { status: 200, "content-disposition": "attachment", "cache-control": "public, max-age=60" },
  ]);
  await undo(await remove());
  expect(await answers()).toEqual(before);
});

const rowOf = (cardId: string) =>
  sql((db) => db.exec("SELECT * FROM site_releases WHERE card_id=? AND current=1", cardId).toArray()[0]);
const stored = async (cardId: string) =>
  (await v3Env.BUCKET!.list({ prefix: `site-releases/${cardId}/` })).objects.map(({ key }) =>
    key.split("/").slice(2).join("/"),
  );

it("shows nothing between the delete and Undo, and survives a second delete and Undo", async () => {
  const { release, load, remove, undo } = await site("undo-twice");
  await release(app, { spa: true });
  const answers = async () => [
    await load("/"),
    await load("/deep"),
    await load("/old/a"),
    await load("/app.txt"),
  ];
  const before = await answers();
  for (const _ of [1, 2]) {
    const changeId = await remove();
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("no such address", { status: 404 }));
    expect(await load("/")).toMatchObject({ status: 404 });
    await undo(changeId);
    expect(await answers()).toEqual(before);
  }
});

it("takes a new release and an earlier version after Undo, and keeps the version before each", async () => {
  const { cardId, release, load, remove, undo } = await site("undo-next");
  await release({ ...app, "index.html": "one" }, { spa: true });
  const second = await release({ ...app, "index.html": "two" }, { spa: true });
  await undo(await remove());
  const third = await release({ ...app, "index.html": "three" }, { spa: true });
  expect(await load("/deep")).toMatchObject({ text: "three" });
  expect(JSON.parse((await rowOf(cardId))!["plan"] as string)).toMatchObject({ previous: second });
  await release({ ...app, "index.html": "two" }, { spa: true });
  expect(await load("/deep")).toMatchObject({ text: "two" });
  await sql((db) =>
    db.exec("UPDATE site_releases SET state='confirmed' WHERE card_id=? AND current=1", cardId),
  );
  now += 60_000;
  await runInDurableObject(kernel(), (instance) => instance.pruneReleases(now));
  const revisions = new Set((await stored(cardId)).map((key) => key.split("/")[0]));
  expect(revisions).toEqual(new Set([third, (await rowOf(cardId))!["revision"]]));
});

it("keeps the version before the live one through a delete and Undo, and cleans up the rest", async () => {
  const { cardId, release, remove, undo } = await site("undo-prune");
  await release({ "index.html": "one" });
  const second = await release({ "index.html": "two" });
  const third = await release({ "index.html": "three" });
  await sql((db) => db.exec("UPDATE site_releases SET state='confirmed' WHERE card_id=?", cardId));
  await undo(await remove());
  now += 60_000;
  await runAlarm(kernel());
  expect(await stored(cardId)).toEqual([`${second}/index.html`, `${third}/index.html`]);
});

it("remembers the live release without its files, beside History and only as long as Undo is offered", async () => {
  const { cardId, release, remove } = await site("undo-size");
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`part-${i}.txt`, "x"]));
  await release({ "index.html": "start", ...many });
  expect((await rowOf(cardId))!["files"]).toContain("part-59.txt");
  const changeId = await remove();
  const kept = () =>
    sql((db) => {
      const blob = getPluginKv(db, DELETED_SITES_KIND, cardId);
      return blob && new TextDecoder().decode(blob);
    });
  expect(JSON.parse((await kept())!)).toMatchObject({ release: { card_id: cardId, current: 1 } });
  expect(await kept()).not.toContain("part-");
  const [history] = await sql((db) =>
    db.exec("SELECT patch FROM changes ORDER BY id DESC LIMIT 1").toArray(),
  );
  expect(history!["patch"]).not.toMatch(/part-|artifactDigest/);
  expect(await stored(cardId)).toHaveLength(61);

  now += SITE_RETENTION_MS;
  await runInDurableObject(kernel(), (instance) => instance.purgeDeletedSites(now));
  expect(await kept()).toBeNull();
  expect(await stored(cardId)).toEqual([]);
  expect(await op("change.undo", { changeId })).toMatchObject({ ok: false });
});

it("waits for the address of the Card that Undo brought back", async () => {
  const { cardId, release, remove, undo } = await site("undo-routing");
  await release(app);
  expect(await rowOf(cardId)).toMatchObject({ state: "routing" });
  await undo(await remove());
  const { state, activated } = (await rowOf(cardId))!;
  const evidence = await sql((db) => routeEvidence(loadGraph(db), cardId as CardId, now));
  expect([state, activated]).toEqual(["routing", evidence]);
});
