import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  const card = { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: host } };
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
