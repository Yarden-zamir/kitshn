import {
  testConfig,
  scenarios,
  checkSite,
  checkTable,
  checkDiskQuotas,
  checkCompoundIndexes,
} from "../../../edge/test/site-conformance.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActiveConfig } from "@kitshn/core/active-site";
import { SDK_SOURCE } from "../../../edge/src/v3/shared/site-sdk.ts";
import { SAMPLES } from "../../../core/src/photo-samples.ts";
import { startActiveTry, type ActiveTryServer } from "./active-try.ts";

const config = {
  state: true,
  kv: true,
  live: true,
  visitorChoices: true,
  collections: { todos: { indexes: ["done"] }, events: { rules: { create: "none" } } },
  queries: { mine: { sql: "SELECT id FROM rows WHERE created_by = :me AND collection = :c", params: ["c"] } },
  uploads: { enabled: true, maxBytes: 8192 },
  hooks: {
    agent: { target: { kind: "card", cardId: "laptop", path: "/todo" }, delivery: "queue" },
    ping: { target: { kind: "card", cardId: "laptop", path: "/ping" }, rateLimit: { max: 1, windowSec: 60 } },
  },
  ops: { restart: { cardId: "web", op: "compose.restart", fixedInput: { service: "app" } } },
  inbound: {
    gh: {
      auth: { secretStore: { storeId: "vault", key: "GH_SECRET" } },
      target: { kind: "collection", collection: "events" },
    },
  },
  notify: { enabled: true, recipients: ["owner"] },
} as unknown as ActiveConfig;

let upstream: Server;
let site: ActiveTryServer;
let base: string;
let dataDir: string;
const logs: string[] = [];

beforeAll(async () => {
  upstream = createServer((req, res) => {
    if (req.url?.startsWith("/missing") || req.url?.startsWith("//")) res.statusCode = 404;
    if (req.url === "/offline") res.statusCode = 503;
    res.setHeader("server-timing", "db;dur=10");
    res.end("<h1>static</h1>");
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  dataDir = mkdtempSync(join(tmpdir(), "kitshn-active-try-"));
  site = await startActiveTry({
    config,
    cardId: "board",
    fallback: new TextEncoder().encode("shell"),
    dataDir,
    secrets: { GH_SECRET: "s3cret" },
    log: (line) => logs.push(line),
    port: 0,
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  });
  base = `http://127.0.0.1:${site.port}`;
});
afterAll(async () => {
  await site.close();
  await new Promise((done) => upstream.close(done));
  rmSync(dataDir, { recursive: true, force: true });
});

it("previews document misses without hiding missing assets or upstream errors", async () => {
  const get = (path: string) => fetch(base + path, { headers: { accept: "text/html" } });
  // Node fetch supplies cors by default. Use the HTTP client for browser navigation headers.
  const { request } = await import("node:http");
  const browser = { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const visit = (path: string, method = "GET", headers: Record<string, string> = browser) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      request(base + path, { method, headers }, (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode!, body }));
      })
        .on("error", reject)
        .end();
    });
  expect(await visit("/missing/1.2?tab=a")).toEqual({ status: 200, body: "shell" });
  expect(await visit("/missing", "HEAD")).toEqual({ status: 200, body: "" });
  // A chat that makes a preview of a shared link takes any type.
  expect(await visit("/missing", "GET", { accept: "*/*" })).toEqual({ status: 200, body: "shell" });
  expect((await visit("/missing.js", "GET", { accept: "*/*" })).status).toBe(404);
  for (const path of ["/missing.js", "//", "//app.js"]) expect((await visit(path)).status).toBe(404);
  expect((await visit("/offline")).status).toBe(503);
  expect((await get("/missing")).status).toBe(404);
});

type Page = { rows: { id: string }[]; cursor: string | null };

/** A call from a page of the site: the CSRF header and its own Origin on every write. */
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/_kitshn/${path}`, {
    method,
    headers: {
      ...(method === "GET" ? {} : { "x-kitshn-requested": "1", origin: base }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Another process that runs `body` on the database of the Site, once it said that it is there. */
async function otherProcess(body: string) {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    ${body}`;
  const child = spawn(process.execPath, ["--no-warnings", "-e", script, join(dataDir, "site.sqlite")], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ended = once(child, "exit");
  await once(child.stdout, "data");
  return { stop: () => void child.kill(), ended };
}

it("takes every write while a test reads the database in a loop from another process (#804)", async () => {
  // A read that is always open: the next one starts before the write can find a gap.
  const reader = await otherProcess(`
    for (let first = true; ; first = false) {
      db.exec("BEGIN");
      db.prepare("SELECT count(*) FROM sqlite_schema").get();
      if (first) console.log("ready");
      pause(5);
      db.exec("COMMIT");
    }`);
  try {
    const failed: number[] = [];
    for (let i = 0; i < 200; i++) {
      const { status } = await call("PUT", "kv/loop", i);
      if (status !== 200) failed.push(status);
    }
    expect(failed).toEqual([]);
  } finally {
    reader.stop();
    await reader.ended;
  }
});

it("writes while another process has a read open", async () => {
  const reader = await otherProcess(`
    db.exec("BEGIN");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    console.log("ready");
    pause(60_000);`);
  try {
    expect((await call("PUT", "kv/open", 1)).status).toBe(200);
  } finally {
    reader.stop();
    await reader.ended;
  }
});

it("waits with a write until another process ends its own", async () => {
  const writer = await otherProcess(`
    db.exec("BEGIN IMMEDIATE");
    console.log("ready");
    pause(300);
    db.exec("COMMIT");`);
  try {
    expect((await call("PUT", "kv/wait", 1)).status).toBe(200);
  } finally {
    await writer.ended;
  }
});

describe("kitshn try: the Active Site runtime", () => {
  it("passes static paths to wrangler and answers me and sdk.js itself", async () => {
    expect(await (await fetch(`${base}/`)).text()).toBe("<h1>static</h1>");
    expect(await (await call("GET", "me")).json()).toMatchObject({
      signedIn: true,
      principalId: "local-use",
      level: "use",
      canUse: true,
    });
    const sdk = await call("GET", "sdk.js");
    expect(sdk.headers.get("content-type")).toContain("javascript");
    expect(await sdk.text()).toBe(SDK_SOURCE);
  });

  it("advertises only actions preview can recover", async () => {
    expect(await (await call("GET", "me")).json()).toMatchObject({
      recovery: { actions: ["row.create", "patch", "delete", "upload"] },
    });
    for (const action of [
      { action: "hook", name: "agent" },
      { action: "op", name: "restart" },
    ]) {
      for (const path of ["prepare", "check"])
        expect((await call("POST", "recovery/" + path, action)).status).toBe(501);
    }
  });
  it("keeps the state document and KV keys with versions, merge patches and If-Match", async () => {
    expect(await (await call("GET", "state")).json()).toMatchObject({ value: null, version: 0 });
    const csrf = await fetch(`${base}/_kitshn/state`, { method: "PUT", body: "{}" });
    expect(csrf.status).toBe(403);
    const put = await call("PUT", "state", { a: 1, b: { c: 2 } });
    expect(put.headers.get("etag")).toBe('"v1"');
    const patched = await call("PATCH", "state", { b: { c: null, d: 3 } });
    expect(await patched.json()).toMatchObject({ value: { a: 1, b: { d: 3 } }, version: 2 });
    const stale = await call("PUT", "state", {}, { "if-match": '"v1"' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "conflict" }, current: { version: 2 } });

    expect((await call("GET", "kv/score")).status).toBe(404);
    expect((await call("PUT", "kv/score", 5)).status).toBe(200);
    expect((await call("PUT", "kv/me/draft", "mine")).status).toBe(200);
    expect(await (await call("GET", "kv/me/draft")).json()).toMatchObject({
      value: "mine",
      updatedBy: "local-use",
    });
    expect((await call("PUT", "kv/me", 1)).status).toBe(400);
    expect((await call("DELETE", "kv/score")).status).toBe(204);
    expect((await call("DELETE", "kv/score")).status).toBe(404);
  });

  it("serves collections with filters, sorts, pages, If-Match and the row rules", async () => {
    for (const [index, done] of [false, true, false].entries())
      expect(
        (await call("POST", `data/todos?id=t${index}`, { title: `t${index}`, done, rank: index })).status,
      ).toBe(201);
    expect((await call("POST", "data/todos?id=t0", {})).status).toBe(409);
    const open = (await (
      await call("GET", `data/todos?where=${encodeURIComponent('{"done":false}')}&sort=data.rank&dir=asc`)
    ).json()) as Page;
    expect(open.rows.map((row: { id: string }) => row.id)).toEqual(["t0", "t2"]);
    const page = (await (await call("GET", "data/todos?limit=2")).json()) as Page;
    expect(page.rows).toHaveLength(2);
    const next = await (
      await call("GET", `data/todos?limit=2&cursor=${encodeURIComponent(page.cursor!)}`)
    ).json();
    expect(next).toMatchObject({ cursor: null, rows: [{ id: "t0" }] });
    expect((await call("PATCH", "data/todos/t1", { done: false }, { "if-match": '"v9"' })).status).toBe(409);
    expect(
      await (await call("PATCH", "data/todos/t1", { done: false }, { "if-match": '"v1"' })).json(),
    ).toMatchObject({
      version: 2,
      data: { title: "t1", done: false },
    });
    expect((await call("DELETE", "data/todos/t2")).status).toBe(204);
    // create: "none" lets no page add a row, even one with control.
    expect((await call("POST", "data/events", {})).status).toBe(403);
    expect((await call("GET", "data/nope")).status).toBe(404);
  });

  it("runs a named query on the tables of SiteDO with :me", async () => {
    const answer = (await (await call("POST", "query/mine", { params: { c: "todos" } })).json()) as Page & {
      truncated: boolean;
    };
    expect(answer.truncated).toBe(false);
    expect(answer.rows.map((row: { id: string }) => row.id).sort()).toEqual(["t0", "t1"]);
    expect((await call("POST", "query/mine", { params: { other: 1 } })).status).toBe(400);
  });

  it("recovers an upload after a lost reply and guards cleanup against a saved reference", async () => {
    const handle = (await (
      await call("POST", "recovery/prepare", { action: "upload", name: "" })
    ).json()) as { id: string };
    const send = () =>
      fetch(`${base}/_kitshn/recovery/upload`, {
        method: "POST",
        headers: { origin: base, "x-kitshn-requested": "1", "x-kitshn-request-id": handle.id },
        body: "contents",
      });
    expect((await send()).status).toBe(201);
    const status = async () => (await call("POST", "recovery/check", handle)).json();
    const { upload } = (await status()) as { upload: { id: string; url: string } };
    expect(await (await send()).json()).toEqual(upload);
    expect((await call("POST", "data/todos?id=attachment", { photo: upload.url })).ok).toBe(true);
    expect(await status()).toMatchObject({ attachment: "attached" });
    const cleanup = () => call("DELETE", "recovery/cleanup/" + upload.id);
    expect((await cleanup()).status).toBe(409);
    expect((await call("DELETE", "data/todos/attachment")).ok).toBe(true);
    expect((await cleanup()).status).toBe(204);
    expect(await status()).toEqual({ status: "removed", id: upload.id });
  });

  it("takes the place out of a photo, and keeps the name in its own letters", async () => {
    for (const [format, sample] of [
      ["jpeg", SAMPLES["jpeg"]!],
      ["mov", SAMPLES["mov"]!],
    ] as const) {
      const photo = sample(false);
      const created = await fetch(`${base}/_kitshn/uploads`, {
        method: "POST",
        headers: {
          "x-kitshn-requested": "1",
          origin: base,
          "content-type": "image/jpeg",
          "x-kitshn-filename": encodeURIComponent(`תמונה 1.${format}`),
        },
        body: photo,
      });
      const upload = (await created.json()) as { url: string };
      expect(upload).toMatchObject({ filename: `תמונה 1.${format}`, sizeBytes: photo.length });
      const file = await fetch(`${base}${upload.url}`);
      expect(file.headers.get("content-disposition")).toContain("%D7%AA%D7%9E%D7%95%D7%A0%D7%94%201");
      expect(Buffer.compare(Buffer.from(await file.arrayBuffer()), sample(true))).toBe(0);
    }
  });

  it("stores uploads and serves them under a sandbox CSP, within maxBytes", async () => {
    const created = await fetch(`${base}/_kitshn/uploads`, {
      method: "POST",
      headers: {
        "x-kitshn-requested": "1",
        origin: base,
        "content-type": "image/png",
        "x-kitshn-filename": "a b.png",
      },
      body: "png-bytes",
    });
    expect(created.status).toBe(201);
    const upload = (await created.json()) as { id: string; url: string };
    expect(upload).toMatchObject({
      filename: "a b.png",
      contentType: "image/png",
      sizeBytes: 9,
      createdBy: "local-use",
    });
    const file = await fetch(`${base}${upload.url}`);
    expect(await file.text()).toBe("png-bytes");
    expect(file.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("accept-ranges")).toBe("bytes");
    // Byte ranges read a slice of the file on disk, and HEAD answers its length with no body.
    const part = await fetch(`${base}${upload.url}`, { headers: { range: "bytes=4-" } });
    expect([part.status, part.headers.get("content-range"), await part.text()]).toEqual([
      206,
      "bytes 4-8/9",
      "bytes",
    ]);
    const first = await fetch(`${base}${upload.url}`, { headers: { range: "bytes=0-2" } });
    expect([first.status, first.headers.get("content-length"), await first.text()]).toEqual([
      206,
      "3",
      "png",
    ]);
    const past = await fetch(`${base}${upload.url}`, { headers: { range: "bytes=9-" } });
    expect([past.status, past.headers.get("content-range")]).toEqual([416, "bytes */9"]);
    const head = await fetch(`${base}${upload.url}`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-length"), head.headers.get("accept-ranges")]).toEqual([
      200,
      "9",
      "bytes",
    ]);
    const big = await fetch(`${base}/_kitshn/uploads`, {
      method: "POST",
      headers: { "x-kitshn-requested": "1", origin: base },
      body: "x".repeat(9000),
    });
    expect(big.status).toBe(413);
    expect((await call("DELETE", `uploads/${upload.id}`)).status).toBe(204);
    expect((await fetch(`${base}${upload.url}`)).status).toBe(404);
  });

  it("applies rate limits and refuses unsupported external services without logging bodies", async () => {
    for (const path of ["hook/ping", "hook/agent", "op/restart", "notify"]) {
      const response = await call("POST", path, { title: "private" });
      expect([response.status, await response.json()]).toMatchObject([
        501,
        { error: { code: "unsupported" } },
      ]);
    }
    expect(logs.join(" ")).not.toContain("private");
    expect((await call("POST", "hook/ping", {})).status).toBe(429);
    expect((await call("POST", "notify", { title: "x", to: "someone" })).status).toBe(400);
    expect((await call("GET", "login")).status).toBe(501);
  });

  it("takes an inbound webhook with its local secret only", async () => {
    const send = (token: string) =>
      fetch(`${base}/_kitshn/in/gh`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "push" }),
      });
    expect((await send("wrong")).status).toBe(401);
    const row = await send("s3cret");
    expect(row.status).toBe(201);
    expect(await row.json()).toMatchObject({
      collection: "events",
      createdBy: null,
      data: { action: "push" },
    });
  });

  it("echoes visitor choices in the local preview", async () => {
    await checkTable(
      new WebSocket(base.replace("http", "ws") + "/_kitshn/live?table=" + "f".repeat(32), {
        headers: { origin: base },
      } as never),
    );
  });

  it("sends kv, row and presence events on /_kitshn/live", async () => {
    const missing = new Set(["presence", "kv", "row"]);
    const socket = new WebSocket(`${base.replace("http", "ws")}/_kitshn/live`, {
      headers: { origin: base },
    } as never);
    const seen = new Promise<void>((done) => {
      socket.onmessage = (event) => {
        missing.delete((JSON.parse(String(event.data)) as { type: string }).type);
        if (missing.size === 0) done();
      };
    });
    await new Promise((done, failed) => {
      socket.onopen = done;
      socket.onerror = failed;
    });
    await call("PUT", "kv/live", 1);
    await call("POST", "data/todos", { title: "live" });
    await seen;
    socket.close();
  });
});

describe("local test identities", () => {
  const options = (identity: string) => ({
    identity,
    config: testConfig,
    cardId: "preview",
    dataDir: join(dataDir, identity),
    secrets: {},
    log: () => {},
    port: 0,
    upstream: base,
  });

  it("upgrades quota accounting and rolls back a failed import", async () => {
    await checkDiskQuotas(async () => {
      const preview = await startActiveTry({ ...options("use"), dataDir: join(dataDir, "quota") });
      return { data: preview.site.data, writeRow: preview.site.writeRow, close: preview.close };
    });
  });

  it("returns the same pages with and without a compound index across value types", async () => {
    const preview = await startActiveTry({ ...options("use"), dataDir: join(dataDir, "index-properties") });
    try {
      checkCompoundIndexes(preview.site.data);
    } finally {
      await preview.close();
    }
  });

  it("keeps edit receipts across a preview restart while changing release and indexes", async () => {
    const opts = {
      ...options("use"),
      dataDir: join(dataDir, "restart"),
      config: { collections: { notes: {} } },
    };
    const first = await startActiveTry({
      ...opts,
      config: {
        collections: { notes: { compoundIndexes: [{ where: ["priority", "status"], sort: "createdAt" }] } },
      },
    });
    const origin = "http://127.0.0.1:" + first.port;
    const release = async () => {
      const reply = await fetch(origin, { method: "HEAD", headers: { connection: "close" } });
      const id = reply.headers.get("x-kitshn-release");
      expect(id).toBeTruthy();
      const timing = reply.headers.get("server-timing")?.split(", ");
      expect(timing?.[0]).toBe(`kitshn;desc="${id}"`);
      expect(timing?.at(-1)).toBe("db;dur=10");
      const page = await fetch(origin, { headers: { connection: "close" } });
      expect(page.headers.get("x-kitshn-release")).toBe(id);
      expect(page.headers.get("server-timing")).toBe(reply.headers.get("server-timing"));
      await page.text();
      return id;
    };
    const indexes = (server: ActiveTryServer) =>
      server.site.data.sql.all(
        "SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'site_compound_*'",
      );
    const send = async (path: string, body: unknown, method: "POST" | "PATCH" = "POST", headers = {}) => {
      const response = await fetch(origin + "/_kitshn/" + path, {
        method,
        body: JSON.stringify(body),
        headers: {
          origin,
          "content-type": "application/json",
          "x-kitshn-requested": "1",
          connection: "close",
          ...headers,
        },
      });
      expect(response.ok).toBe(true);
      return (await response.json()) as Record<string, unknown>;
    };
    let preview: ActiveTryServer | undefined = first;
    try {
      const before = await release();
      expect(indexes(first)).toHaveLength(1);
      const row = await send("data/notes?id=task", { status: "open" });
      const handle = await send("recovery/prepare", { action: "patch", name: "notes" });
      const patch = () =>
        send("recovery/edit/notes/task", { status: "closed" }, "PATCH", {
          "x-kitshn-request-id": handle["id"],
          "if-match": JSON.stringify(row["revision"]),
        });
      await patch();
      await first.close();
      preview = undefined;
      preview = await startActiveTry({ ...opts, port: first.port });
      expect(await release()).not.toBe(before);
      expect(indexes(preview)).toHaveLength(0);
      const receipt = { status: "committed", id: "task" };
      expect(await send("recovery/check", handle)).toEqual(receipt);
      expect(await patch()).toEqual(receipt);
      expect(preview.site.data.getRow("notes", "task")).toMatchObject({
        version: 2,
        data: { status: "closed" },
      });
    } finally {
      await preview?.close();
    }
  });

  it("declines anonymous recovery before issuing a handle on plain HTTP", async () => {
    const preview = await startActiveTry(options("anonymous"));
    const origin = "http://127.0.0.1:" + preview.port;
    try {
      expect(await (await fetch(origin + "/_kitshn/me")).json()).not.toHaveProperty("recovery");
      const response = await fetch(origin + "/_kitshn/recovery/init", {
        method: "POST",
        headers: { origin, "x-kitshn-requested": "1", "content-type": "application/json" },
        body: JSON.stringify({ collection: "requests" }),
      });
      expect(response.status).toBe(501);
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(await response.text()).toContain("HTTPS");
    } finally {
      await preview.close();
    }
  });

  it.each(scenarios)("applies the shared policy to $identity", async (scenario) => {
    const preview = await startActiveTry(options(scenario.identity));
    const origin = "http://127.0.0.1:" + preview.port;
    try {
      await checkSite(scenario, (path, init) =>
        fetch(origin + path, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers)),
            origin,
            "x-kitshn-site-viewer": JSON.stringify({ level: "control" }),
          },
        }),
      );
    } finally {
      await preview.close();
    }
  });

  it.each([
    ["anonymous", 401],
    ["view", 403],
    ["expired", 403],
  ] as const)("checks %s before an unsupported operation", async (identity, status) => {
    const preview = await startActiveTry({ ...options(identity), config });
    const origin = "http://127.0.0.1:" + preview.port;
    try {
      for (const path of ["op/restart", "notify", "hook/agent"]) {
        const response = await fetch(origin + "/_kitshn/" + path, {
          method: "POST",
          headers: { origin, "x-kitshn-requested": "1" },
          body: "{}",
        });
        expect(response.status, path).toBe(status);
      }
    } finally {
      await preview.close();
    }
  });

  it.each(["", "?table=" + "b".repeat(32)])(
    "refuses a live upgrade %s without a grant or with a foreign origin",
    async (query) => {
      const preview = await startActiveTry({ ...options("expired"), config });
      const origin = "http://127.0.0.1:" + preview.port;
      try {
        for (const [target, source] of [
          [origin, origin],
          [base, "https://elsewhere.example"],
        ] as const) {
          const socket = new WebSocket(target.replace("http", "ws") + "/_kitshn/live" + query, {
            headers: { origin: source },
          } as never);
          const opened = await new Promise<boolean>((done) => {
            socket.onopen = () => done(true);
            socket.onerror = () => done(false);
          });
          socket.close();
          expect(opened).toBe(false);
        }
      } finally {
        await preview.close();
      }
    },
  );

  it("plays a person who signed in and is no Member", async () => {
    const preview = await startActiveTry({ ...options("visitor"), config });
    try {
      const me = await fetch("http://127.0.0.1:" + preview.port + "/_kitshn/me");
      expect(await me.json()).toMatchObject({ signedIn: true, name: null, kind: "visitor", level: "use" });
    } finally {
      await preview.close();
    }
  });

  it("keeps reads in Pause, refuses writes and rejects an unknown identity", async () => {
    await expect(startActiveTry(options("unknown"))).rejects.toThrow("KITSHN_TRY_AS");
    const preview = await startActiveTry({ ...options("paused"), config });
    const origin = "http://127.0.0.1:" + preview.port;
    try {
      const socket = new WebSocket(origin.replace("http", "ws") + "/_kitshn/live?table=" + "a".repeat(32), {
        headers: { origin },
      } as never);
      const opened = await new Promise<boolean>((resolve) => {
        socket.onopen = () => resolve(true);
        socket.onerror = () => resolve(false);
      });
      socket.close();
      expect(opened).toBe(false);
      const state = origin + "/_kitshn/state";
      expect((await fetch(state)).status).toBe(200);
      expect(
        (await fetch(state, { method: "PUT", headers: { origin, "x-kitshn-requested": "1" }, body: "{}" }))
          .status,
      ).toBe(503);
    } finally {
      await preview.close();
    }
  });
});
