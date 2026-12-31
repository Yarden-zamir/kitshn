import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core";
import { OLD_ASSET_MS } from "@kitshn/core/paths";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { putCfObject, putMeta } from "../src/v3/db/store.ts";
import { resolvePublicHost } from "../src/v3/kernel/content.ts";
import { HOST_TTL_MS, pageKey, type Publication } from "../src/v3/public-page.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { dev, kernel, made, op, person, v3Env, wire } from "./worker.ts";

/**
 * A page that was open during a release loads its later parts (#787): through the production Worker, its kernel and
 * real R2.
 */

let now = 0;
beforeEach(() => {
  stubAccessCerts();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

const types = { js: "text/javascript", css: "text/css", html: "text/html", png: "image/png" };
const typeOf = (path: string) => types[path.split(".").at(-1) as keyof typeof types] ?? "application/json";
const sql = <T>(run: (sql: SqlStorage) => T) =>
  runInDurableObject(kernel(), (_, state) => run(state.storage.sql));

/** The alarm brings the public copies up to date, and no Worker remembers an older answer. */
async function seen() {
  await runAlarm(kernel());
  now += HOST_TTL_MS;
}

async function site(name: string, everyone = true) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    {
      name: "site",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: host } },
    },
    "cardId",
  );
  const shared = everyone ? await wire(cardId, "everyone", "view") : null;
  let count = 0;
  /** A release as a deploy makes it. Every Worker knows it when this returns. */
  const release = async (files: Record<string, string>, spa = false) => {
    const manifest = {
      key: "site",
      move: false,
      spa,
      files: Object.entries(files)
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .map(([path, text]) => ({
          path,
          contentType: typeOf(path),
          sha256: createHash("sha256").update(text).digest("hex"),
        })),
    };
    const revision = await made("release.deploy", { cardId, requestId: `r${++count}`, manifest }, "revision");
    for (const [path, text] of Object.entries(files)) {
      const input = JSON.stringify({ cardId, revision, path });
      const sent = await dev("/op/release.upload", {
        method: "POST",
        headers: { "x-kitshn-input": input, "content-type": "application/octet-stream" },
        body: text,
      });
      expect(sent.status).toBe(200);
    }
    expect(await op("release.activate", { cardId, revision, manifest })).toMatchObject({ ok: true });
    await seen();
  };
  /** The keys that one request reads in R2, without the public copy of the address. */
  const reads: string[] = [];
  const bucket = v3Env.BUCKET!;
  const counted = new Proxy(bucket, {
    get: (_, name) => {
      const method = Reflect.get(bucket, name) as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if ((name === "get" || name === "head") && String(args[0]).startsWith("site-releases/"))
          reads.push(String(args[0]).split("/").slice(3).join("/"));
        return method.apply(bucket, args);
      };
    },
  });
  let settings: V3Env = { ...v3Env, BUCKET: counted };
  /** From now on only R2 answers. */
  const stopKernel = () => {
    const kernel = new Proxy({}, { get: () => () => Promise.reject(new Error("The kernel is stopped.")) });
    settings = { ...settings, KITSHN: { getByName: () => kernel } as unknown as V3Env["KITSHN"] };
  };
  const load = async (path: string, headers: Record<string, string> = {}) => {
    reads.length = 0;
    const later: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => void later.push(work) } as ExecutionContext;
    const response = await worker.fetch(new Request(`https://${host}${path}`, { headers }), settings, ctx);
    const text = await response.text();
    await Promise.all(later);
    return { status: response.status, text, headers: response.headers };
  };
  const got = async (path: string, headers?: Record<string, string>) => {
    const { status, text } = await load(path, headers);
    return status === 200 ? text : status;
  };
  return { host, cardId, shared, release, load, got, reads, stopKernel };
}
const v1 = { "index.html": "page 1", "assets/part-DiwrgTda.js": "part 1" };
const v2 = { "index.html": "page 2", "assets/part-BxQmZkLp.js": "part 2" };

it("gives an open page its scripts and styles of the version before for one day", async () => {
  const { release, load, got, reads } = await site("open-day");
  await release({ ...v1, "assets/look-C3d_x-9Z.css": "look 1" });
  expect(await got("/")).toBe("page 1");
  await release(v2);
  const live = now - HOST_TTL_MS;
  expect(await got("/")).toBe("page 2");
  const part = await load("/assets/part-DiwrgTda.js");
  expect(part).toMatchObject({ status: 200, text: "part 1" });
  expect(part.headers.get("content-type")).toBe("text/javascript");
  // One more look than for any file that is not there.
  expect(reads).toEqual(["assets/part-DiwrgTda.js", "assets/part-DiwrgTda.js"]);
  expect(await got("/assets/look-C3d_x-9Z.css")).toBe("look 1");
  now = live + OLD_ASSET_MS - 1;
  expect(await got("/assets/part-DiwrgTda.js")).toBe("part 1");
  // The Worker still has the answer of the kernel from a moment ago.
  now = live + OLD_ASSET_MS;
  expect(await got("/assets/part-DiwrgTda.js")).toBe(404);
  expect(reads).toEqual(["assets/part-DiwrgTda.js"]);
  now += 60_000;
  expect(await got("/assets/part-DiwrgTda.js")).toBe(404);
  expect(await got("/")).toBe("page 2");
});

it("keeps everything else in the version before out of reach", async () => {
  const { release, got, reads } = await site("open-rest");
  const rest = ["about.html", "photo-DiwrgTda.png", "data-DiwrgTda.json", "app.js", "config-production.js"];
  await release({ ...v1, ...Object.fromEntries(rest.map((path) => [path, "old"])) });
  await release(v2);
  for (const path of rest) {
    expect(await got("/" + path), path).toBe(404);
    expect(reads, path).toEqual([path]);
  }
});

it("takes a file that both versions have from the live one, and the start page never for a script", async () => {
  const { release, got } = await site("open-both");
  await release({ ...v1, "same-DiwrgTda.js": "old" });
  await release({ ...v2, "same-DiwrgTda.js": "new" }, true);
  expect(await got("/same-DiwrgTda.js")).toBe("new");
  expect(await got("/some/route", { "sec-fetch-mode": "navigate" })).toBe("page 2");
  expect(await got("/assets/part-DiwrgTda.js")).toBe("part 1");
  expect(await got("/assets/part-NeverWas.js")).toBe(404);
});

it("ends with the next release, and works in the same way when an earlier version comes back", async () => {
  const { release, got } = await site("open-back");
  await release(v1);
  await release(v2);
  await release(v1);
  expect(await got("/assets/part-BxQmZkLp.js")).toBe("part 2");
  await release({ "index.html": "page 3" });
  expect(await got("/assets/part-DiwrgTda.js")).toBe("part 1");
  expect(await got("/assets/part-BxQmZkLp.js")).toBe(404);
});

it("ends at once with a second release of the same files", async () => {
  const { release, got } = await site("open-clean");
  await release({ ...v1, "assets/leak-DiwrgTda.js": "a key" });
  await release(v2);
  expect(await got("/assets/leak-DiwrgTda.js")).toBe("a key");
  await release(v2);
  expect(await got("/assets/leak-DiwrgTda.js")).toBe(404);
});

it("behaves as before for a release that does not name the version before", async () => {
  const { cardId, release, got } = await site("open-older");
  await release(v1);
  await release(v2);
  await sql((db) => {
    db.exec("UPDATE site_releases SET plan=json_remove(plan,'$.previous') WHERE card_id=?", cardId);
    putMeta(db, "pages_dirty", "1");
  });
  await seen();
  expect(await got("/assets/part-DiwrgTda.js")).toBe(404);
});

it("reads the same rows for a visitor, with and without a version before", async () => {
  const { host, release } = await site("open-rows");
  const rows = () =>
    sql((db) => {
      const { sql: tracked, cost } = trackSql(db);
      const answer = resolvePublicHost(tracked, host, now);
      return { read: cost().rowsRead, before: "before" in answer };
    });
  await release(v1);
  const first = await rows();
  await release(v2);
  expect([first.before, await rows()]).toEqual([false, { read: first.read, before: true }]);
});

it("gives old files only to who may open the Site now", async () => {
  const { host, cardId, shared, release, load, got } = await site("open-closed");
  const email = "open-closed@example.com";
  await wire(cardId, await person(email), "view");
  await sql((db) =>
    putCfObject(db, {
      kind: "access_app",
      key: `${cardId}:${host}`,
      desired: null,
      applied: { id: "app-open-closed", aud: "open-closed-aud" },
      error: null,
      retryAt: null,
    }),
  );
  await release(v1);
  await release(v2);
  const old = "/assets/part-DiwrgTda.js";
  expect(await got(old)).toBe("part 1");
  expect(await op("wire.delete", { wireId: shared })).toMatchObject({ ok: true });
  await seen();
  expect(await got(old)).toBe(403);
  const cookie = { cookie: "__Host-kitshn-login-token=" + (await accessToken("open-closed-aud", { email })) };
  const mine = await load(old, cookie);
  expect(mine).toMatchObject({ status: 200, text: "part 1" });
  expect(mine.headers.get("cache-control")).toBe("private, no-cache");
  now += OLD_ASSET_MS;
  const issuedAt = Math.floor(now / 1000);
  const login = await accessToken("open-closed-aud", { email }, { issuedAt, expiresAt: issuedAt + 300 });
  const later = { cookie: "__Host-kitshn-login-token=" + login };
  expect(await got("/", later)).toBe("page 2");
  expect(await got(old, later)).toBe(404);
});

it("serves old files from the public copy of an address too, which stays as it is after the day", async () => {
  const { host, release, got, stopKernel } = await site("open-copy");
  await release(v1);
  await release(v2);
  const copy = async () => (await v3Env.BUCKET!.get(pageKey(host)))!.json<Publication>();
  const { answer } = await copy();
  expect(answer).toMatchObject({ kind: "public-site", before: { until: expect.any(Number) } });
  stopKernel();
  now += HOST_TTL_MS;
  expect(await got("/assets/part-DiwrgTda.js")).toBe("part 1");
  now += OLD_ASSET_MS;
  expect(await got("/")).toBe("page 2");
  expect(await got("/assets/part-DiwrgTda.js")).toBe(404);
  await sql((db) => putMeta(db, "pages_dirty", "1"));
  await runAlarm(kernel());
  expect((await copy()).answer).toEqual(answer);
});
