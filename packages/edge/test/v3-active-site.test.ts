import { EVENT_ROWS_PER_DAY } from "../src/v3/kernel/pubsub.ts";
import { drainSubmissions, nextSubmission, type SiteSubmission } from "../src/v3/site/submissions.ts";
import { MAX_VALUE_BYTES, type RowPage, type RowWrite } from "@kitshn/core/active-site";
import { testConfig, scenarios, checkSite } from "./site-conformance.ts";
import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { DEFAULT_VISITOR_LIMITS, KERNEL_SETS, PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { CLAIM_STALE_MS, SiteAction } from "../src/v3/kernel/site-actions.ts";
import { getCard, putCard, putMeta, putJob } from "../src/v3/db/store.ts";
import { claimSitePurge } from "../src/v3/kernel/site-retention.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { writeDevices } from "../src/v3/kernel/parity.ts";
import { secretsKey, writeSecret } from "../src/v3/kernel/secrets.ts";
import {
  DEFAULT_PUBLIC_RATE_LIMIT,
  HOOK_TOTAL_FACTOR,
  personalScope,
  type ActiveConfig,
} from "@kitshn/core/active-site";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import worker from "../src/v3/worker.ts";
import { SiteDO } from "../src/v3/site/do.ts";
import { MAX_PAGE_BYTES, type SiteData } from "../src/v3/shared/site-data.ts";
import { SDK_SOURCE } from "../src/v3/shared/site-sdk.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import {
  dev,
  kernel,
  made,
  op,
  type OpBody,
  person,
  setPause,
  upstream as targets,
  v3Env,
  wire,
} from "./worker.ts";
import { card as storeCard } from "../src/v3/db/testkit.ts";
import type { JsonObject } from "@kitshn/core";
import { until } from "./wait.ts";

/** Active Sites slice 2: `/_kitshn/*` on a site host through the production Worker, with real Access tokens. */

beforeEach(() => stubAccessCerts());

const PER_DAY = DEFAULT_VISITOR_LIMITS.perDay as number;

/** All boards share one kitshn, and everybody in it can open a public Site, so each board has an Ana of its own. */
const anaOf = (board: string) => `Ana of ${board}`;

/**
 * A public site card (`everyone` views it) on `<name>.example.com`. Ana signs in with two emails behind one identity
 * and holds `use`; Bob holds `use` and sits in the set `crew`; Carol is a known person with no Wire of her own.
 */
async function board(name: string, active: ActiveConfig | null) {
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
  await wire(cardId, "everyone", "view");
  const emails = {
    ana: `ana-${name}@example.com`,
    anaPhone: `ana-phone-${name}@example.com`,
    bob: `bob-${name}@example.com`,
    carol: `carol-${name}@example.com`,
  };
  const leaves = {
    ana: await person(emails.ana),
    anaPhone: await person(emails.anaPhone),
    bob: await person(emails.bob),
    carol: await person(emails.carol),
  };
  const identity = await made(
    "member.set",
    { memberId: null, name: anaOf(name), kind: "identity", add: [leaves.ana, leaves.anaPhone] },
    "memberId",
  );
  const crew = await made(
    "member.set",
    { memberId: null, name: `crew-${name}`, kind: "set", add: [leaves.bob] },
    "memberId",
  );
  await wire(cardId, identity, "use");
  await wire(cardId, crew, "use");
  if (active !== null) await made("site.configure", { cardId, active }, "changeId");
  return { host, cardId, emails, leaves, identity, crew };
}

type Who = string | null;

/** A release of one file, as the map and `kitshn publish` make it. */
async function publishFile(cardId: string, path: string, text: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const manifest = { key: "site", move: false, files: [{ path, contentType: "text/html", sha256 }] };
  const revision = await made(
    "release.deploy",
    { cardId, requestId: crypto.randomUUID(), manifest },
    "revision",
  );
  const upload = await dev("/op/release.upload", {
    method: "POST",
    headers: {
      [INPUT_HEADER]: JSON.stringify({ cardId, revision, path }),
      "content-length": String(text.length),
    },
    body: text,
  });
  expect(await upload.json()).toMatchObject({ ok: true });
  await made("release.activate", { cardId, revision, manifest }, "revision");
}

/**
 * H1: the AUD of the Access app of a card host, as the reconciler makes it (`<cardId>:<host>`). A card host takes the
 * tokens of its own apps only, never those of the admin app or of another host.
 */
async function hostAud(host: string): Promise<string> {
  const aud = `aud-${host}`;
  await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  return aud;
}

/** A request on the site host. A signed-in visitor carries the host cookie that the login app set. */
async function visit(host: string, path: string, who: Who, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (who !== null)
    headers.set(
      "cookie",
      // Some tests move the clock by an hour.
      `__Host-kitshn-login-token=${await accessToken(await hostAud(host), { email: who }, { expiresAt: Math.floor(Date.now() / 1000) + 7200 })}`,
    );
  return worker.fetch(new Request(`https://${host}${path}`, { ...init, headers }), v3Env);
}

/** A write from a page of the site: same origin, with the CSRF header. */
const write = (
  host: string,
  path: string,
  who: Who,
  method: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  visit(host, path, who, {
    method,
    headers: {
      origin: `https://${host}`,
      "x-kitshn-requested": "1",
      "content-type": "application/json",
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/**
 * Makes `call`, which its Site limits to `max` calls of a visitor, up to the last one that passes and the first one that does
 * not. Answers those three. The Site counts in its memory, so the calls between them only count there.
 */
async function upToLimit(cardId: string, max: number, call: () => Promise<Response>) {
  const counts = vi.spyOn(SiteDO.prototype, "rateLimit");
  try {
    const status = async () => {
      const answer = await call();
      await answer.body?.cancel();
      return answer.status;
    };
    const first = await status();
    expect(counts, "one look at the limit for each call").toHaveBeenCalledOnce();
    const [buckets, windowSec] = counts.mock.calls[0]!;
    await runInDurableObject(v3Env.SITE_DO!.getByName(cardId), async (site) => {
      for (let i = 2; i < max; i++) expect(await site.rateLimit(buckets, windowSec)).toBe(true);
    });
    return [first, await status(), await status()];
  } finally {
    counts.mockRestore();
  }
}

const json = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as Record<string, unknown>,
});

async function openLive(host: string, who: Who, query = "") {
  const response = await visit(host, "/_kitshn/live" + query, who, {
    headers: { upgrade: "websocket", origin: `https://${host}` },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  const messages: Array<Record<string, unknown>> = [];
  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)) as Record<string, unknown>);
  });
  return { socket, messages };
}

const siteObjectExists = async (cardId: string) => {
  const target = v3Env.SITE_DO!.idFromName(cardId);
  return (await listDurableObjectIds(v3Env.SITE_DO!)).some((id) => id.equals(target));
};

describe("plain HTTP (K-1116)", () => {
  const plain = (host: string, path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`http://${host}${path}`, { redirect: "manual", ...init }), v3Env);

  it("sends every request of a Site to HTTPS before anything else answers it (#806)", async () => {
    const active = await board("plain-http", { state: true });
    const files = (await board("plain-http-files", null)).host;
    const hidden = "plain-http-private.example.com";
    await made(
      "card.create",
      {
        name: "site",
        roomId: PRIVATE_ROOM_ID,
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: hidden } },
      },
      "cardId",
    );
    for (const host of [active.host, files, hidden])
      for (const [method, path] of [
        ["GET", "/a%20b/%2Fc//d?x=1&y=a+b&z=%2F%3F"],
        ["HEAD", "/?"],
        ["POST", "/form"],
        ["GET", "/_kitshn/me"],
        ["GET", "/_kitshn/login?next=%2Fa"],
        ["PUT", "/_kitshn/state"],
      ] as const) {
        const response = await plain(host, path, { method, ...(method === "PUT" ? { body: "1" } : {}) });
        expect([response.status, response.headers.get("location")], method + path).toEqual([
          308,
          `https://${host}${path}`,
        ]);
        expect(response.headers.get("strict-transport-security")).toBeNull();
        expect((await visit(host, path, null, { method: "GET", redirect: "manual" })).status).not.toBe(308);
      }
    expect((await json(await visit(active.host, "/_kitshn/state", null))).body).toMatchObject({
      value: null,
    });
  });

  it("sends a new Site to HTTPS that the kept lookup of its host does not know yet", async () => {
    await dev("/api/state");
    const host = "plain-http-new.example.com";
    const origin = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("nothing"));
    expect((await plain(host, "/")).status).toBe(200);
    origin.mockRestore();
    stubAccessCerts();
    expect((await board("plain-http-new", { state: true })).host).toBe(host);
    const response = await plain(host, "/_kitshn/me?a=1");
    expect([response.status, response.headers.get("location")]).toEqual([
      308,
      `https://${host}/_kitshn/me?a=1`,
    ]);
  });

  it("leaves an app on a machine on HTTP, because a device may call it", async () => {
    await dev("/api/state");
    const origin = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("app"));
    try {
      const response = await plain("machine-app.example.com", "/hook?a=1", { method: "POST", body: "x" });
      expect([response.status, await response.text()]).toEqual([200, "app"]);
      expect((origin.mock.calls[0]![0] as Request).url).toBe("http://machine-app.example.com/hook?a=1");
    } finally {
      origin.mockRestore();
    }
  });
});

describe("a plain static site", () => {
  it("keeps a forwarded address restricted after a reviewed share, revocation and expiry", async () => {
    await dev("/api/state");
    const host = "reviewed-share.example.com";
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
    const who = await person("reader@example.com");
    await person("other@example.com");
    await publishFile(cardId, "index.html", "Lunch");
    const aud = await hostAud(host);
    const reader = await accessToken(aud, { email: "reader@example.com" });
    const other = await accessToken(aud, { email: "other@example.com" });
    const open = (token: string) =>
      worker.fetch(
        new Request("https://" + host + "/", { headers: { cookie: "__Host-kitshn-login-token=" + token } }),
        v3Env,
      );
    const checked = async (name: string, input: object) => {
      const review = await op("state.access", { _passive: true, call: { op: name, input } });
      expect(review.data?.kind).toBe("direct");
      const { caller, previous, impactId } = review.data!;
      const result = await op(name, {
        input,
        reviewedWire: { viewerId: caller, expectedWire: previous, impactId },
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.data;
    };
    const share = () =>
      checked("wire.set", {
        wireId: null,
        who,
        targetKind: "card",
        targetId: cardId,
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: Date.now() + 3600000,
      });
    expect((await open(reader)).status).toBe(403);
    const first = await share();
    expect(await (await open(reader)).text()).toBe("Lunch");
    expect((await open(other)).status).toBe(403);
    await checked("wire.delete", { wireId: first?.wireId });
    expect((await open(reader)).status).toBe(403);
    const second = await share();
    expect((await open(reader)).status).toBe(200);
    await runInDurableObject(kernel(), (_, state) => {
      state.storage.sql.exec("UPDATE wires SET ends_at=? WHERE id=?", Date.now() - 1, String(second?.wireId));
    });
    expect((await open(reader)).status).toBe(403);
    expect((await open(other)).status).toBe(403);
  });

  it("keeps /_kitshn/ as static paths, makes no SiteDO, and refuses uploads below _kitshn/", async () => {
    const { host, cardId } = await board("plain", null);
    for (const path of ["/_kitshn/me", "/_kitshn/state", "/_kitshn/kv/x"])
      expect((await visit(host, path, null)).status).toBe(404);
    expect(await siteObjectExists(cardId)).toBe(false);
    await expect(publishFile(cardId, "_kitshn/sdk.js", "//")).rejects.toThrow('"code":"invalid"');
  });
});

describe("an Active Site", () => {
  it("answers /_kitshn/me with one principal across the leaves of an identity, and never redirects", async () => {
    const { host, emails, leaves, identity, crew } = await board("me", { state: true });
    const me = async (who: Who) => json(await visit(host, "/_kitshn/me", who));
    const ana = await me(emails.ana);
    expect(ana).toEqual({
      status: 200,
      body: {
        saveScope: expect.any(String),
        signedIn: true,
        principalId: identity,
        leafId: leaves.ana,
        name: anaOf("me"),
        kind: "identity",
        sets: ["all:members", "all:people"],
        level: "use",
        canView: true,
        canUse: true,
        canControl: false,
        passkey: false,
      },
    });
    expect((await me(emails.anaPhone)).body).toMatchObject({
      principalId: identity,
      leafId: leaves.anaPhone,
    });
    expect((await me(emails.bob)).body).toMatchObject({
      principalId: leaves.bob,
      leafId: leaves.bob,
      kind: "person",
      // The order of the sets follows the ids of the Members, and a set id is random.
      sets: expect.arrayContaining([crew, "all:members", "all:people"]),
      level: "use",
    });
    expect((await me(emails.carol)).body).toMatchObject({ signedIn: true, level: "view", canUse: false });
    expect(await me(null)).toEqual({
      status: 200,
      body: {
        saveScope: expect.any(String),
        signedIn: false,
        principalId: null,
        leafId: "everyone",
        name: null,
        kind: "everyone",
        sets: [],
        level: "view",
        canView: true,
        canUse: false,
        canControl: false,
        passkey: false,
      },
    });
  });

  it("sends /_kitshn/login back to a path of the site only", async () => {
    const { host, emails } = await board("login", { state: true });
    const login = (next: string | null) =>
      visit(host, `/_kitshn/login${next === null ? "" : `?next=${encodeURIComponent(next)}`}`, emails.bob, {
        redirect: "manual",
      });
    for (const bad of ["//evil.com", "https://evil.com", "/\\evil.com", "evil.com"])
      expect((await login(bad)).status, bad).toBe(400);
    const back = await login("/app?x=1");
    expect([back.status, back.headers.get("location")]).toEqual([302, "/app?x=1"]);
    expect((await login(null)).headers.get("location")).toBe("/");
  });

  it("refuses a write without the CSRF header, from another origin, or from a cross-site fetch", async () => {
    const { host, emails } = await board("csrf", { state: true });
    const put = (headers: Record<string, string>) =>
      visit(host, "/_kitshn/state", emails.bob, { method: "PUT", headers, body: "{}" });
    expect((await put({ origin: `https://${host}` })).status).toBe(403);
    expect((await put({ origin: "https://evil.com", "x-kitshn-requested": "1" })).status).toBe(403);
    expect((await put({ "sec-fetch-site": "cross-site", "x-kitshn-requested": "1" })).status).toBe(403);
    expect((await put({ "sec-fetch-site": "same-origin", "x-kitshn-requested": "1" })).status).toBe(200);
    expect((await put({ origin: `https://${host}`, "x-kitshn-requested": "1" })).status).toBe(200);
  });

  it("keeps reads and refuses writes during a Pause", async () => {
    const { host, emails } = await board("paused", { state: true });
    const kernel = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(kernel, (_, state) => putMeta(state.storage.sql, PAUSE_MODE_KEY, "pause"));
    try {
      expect((await visit(host, "/_kitshn/state", null)).status).toBe(200);
      expect((await write(host, "/_kitshn/state", emails.bob, "PUT", { a: 1 })).status).toBe(503);
    } finally {
      await runInDurableObject(kernel, (_, state) => putMeta(state.storage.sql, PAUSE_MODE_KEY, "off"));
    }
  });

  it("takes delayed saves of the same person only, also from another login of theirs (#803)", async () => {
    const { host, emails } = await board("save-bound", { state: true, kv: true });
    const scope = (await json(await visit(host, "/_kitshn/me", emails.ana))).body.saveScope as string;
    expect(scope).toBeTruthy();
    const header = { "x-kitshn-scope": scope };
    for (const path of ["state", "kv/shared", "kv/me/draft"]) {
      const target = "/_kitshn/autosave/" + path;
      expect((await write(host, target, emails.ana, "PUT", 1, header)).status).toBe(200);
      const refused = async (who: Who) =>
        (await json(await write(host, target, who, "PUT", 2, header))).body.error;
      expect(await refused(emails.bob)).toMatchObject({ code: "identity-changed" });
      // The session ended: the person learns to sign in, not that the account changed.
      expect(await refused(null)).toMatchObject({ code: "sign-in" });
      expect((await json(await visit(host, "/_kitshn/" + path, emails.ana))).body.value).toBe(1);
      expect((await write(host, target, emails.anaPhone, "PUT", 3, header)).status).toBe(200);
      expect((await json(await visit(host, "/_kitshn/" + path, emails.ana))).body.value).toBe(3);
    }
  });
  it("checks revisions, permissions and Pause on guarded reads and writes", async () => {
    const { host, emails } = await board("save-conditions", { kv: true });
    const headers = async (who: Who) => ({
      "x-kitshn-scope": String((await json(await visit(host, "/_kitshn/me", who))).body.saveScope),
    });
    const target = "/_kitshn/autosave/kv/note";
    const header = await headers(emails.ana);
    const read = async () => json(await visit(host, target, emails.ana, { headers: header }));
    expect((await visit(host, "/_kitshn/autosave/unknown", emails.ana)).status).toBe(404);
    expect(await read()).toMatchObject({ status: 404, body: { error: { code: "missing-key" } } });
    const absent = { ...header, "if-match": '"v0"' };
    expect((await write(host, target, emails.ana, "DELETE", undefined, absent)).status).toBe(404);
    const first = await json(
      await write(host, target, emails.ana, "PATCH", { nested: { old: true } }, absent),
    );
    expect(first.status).toBe(200);
    expect((await write(host, target, emails.ana, "DELETE", undefined, absent)).status).toBe(409);
    const guarded = (revision: unknown) => ({ ...header, "if-match": JSON.stringify(revision) });
    const second = await json(
      await write(host, target, emails.ana, "PATCH", { nested: null }, guarded(first.body.revision)),
    );
    expect(second.status).toBe(200);
    expect(
      (
        await write(
          host,
          target,
          emails.ana,
          "PATCH",
          { nested: { fresh: true } },
          guarded(first.body.revision),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await write(
          host,
          target,
          emails.ana,
          "PATCH",
          { nested: { fresh: true } },
          guarded(second.body.revision),
        )
      ).status,
    ).toBe(200);
    const current = await read();
    expect(current.body.value).toEqual({ nested: { fresh: true } });
    for (const who of [emails.carol, null]) {
      const matching = await headers(who);
      for (const method of ["PATCH", "DELETE"])
        expect(
          (await write(host, target, who, method, method === "PATCH" ? {} : undefined, matching)).status,
        ).toBe(who ? 403 : 401);
    }
    await setPause("pause");
    try {
      expect((await read()).status).toBe(200);
      for (const method of ["PATCH", "DELETE"])
        expect(
          (await write(host, target, emails.ana, method, method === "PATCH" ? {} : undefined, header)).status,
        ).toBe(503);
    } finally {
      await setPause("off");
    }
    expect(
      (await write(host, target, emails.ana, "DELETE", undefined, guarded(current.body.revision))).status,
    ).toBe(204);
  });
  it("stores state with versions, merge patches and If-Match conflicts", async () => {
    const { host, emails, leaves, identity } = await board("state", { state: true });
    expect(await json(await visit(host, "/_kitshn/state", null))).toEqual({
      status: 200,
      body: { value: null, version: 0, updatedAt: null, updatedBy: null },
    });
    expect((await write(host, "/_kitshn/state", null, "PUT", { a: 1 })).status).toBe(401);
    expect((await write(host, "/_kitshn/state", emails.carol, "PUT", { a: 1 })).status).toBe(403);
    const first = await write(host, "/_kitshn/state", emails.bob, "PUT", { a: 1, b: 1, list: [1] });
    expect(first.headers.get("etag")).toBe('"v1"');
    expect((await json(first)).body).toMatchObject({ version: 1, updatedBy: leaves.bob });
    // Two writers patch sibling keys; neither clobbers the other, and null removes a key.
    await write(host, "/_kitshn/state", emails.ana, "PATCH", { a: 2 });
    await write(host, "/_kitshn/state", emails.bob, "PATCH", { b: null, c: { d: 1 } });
    const read = await json(await visit(host, "/_kitshn/state", null));
    expect(read.body).toMatchObject({
      value: { a: 2, list: [1], c: { d: 1 } },
      version: 3,
      updatedBy: leaves.bob,
    });
    const stale = await json(
      await write(host, "/_kitshn/state", emails.ana, "PATCH", { a: 3 }, { "if-match": '"v1"' }),
    );
    expect(stale).toMatchObject({
      status: 409,
      body: { current: { version: 3, value: { a: 2, list: [1], c: { d: 1 } } } },
    });
    const fresh = await json(
      await write(host, "/_kitshn/state", emails.ana, "PUT", { reset: true }, { "if-match": '"v3"' }),
    );
    expect(fresh.body).toMatchObject({ version: 4, updatedBy: identity, value: { reset: true } });
    // kv is off on this site.
    expect((await visit(host, "/_kitshn/kv/x", null)).status).toBe(404);
  });

  it("keeps shared kv keys and per-principal kv/me keys apart", async () => {
    const { host, emails } = await board("kv", { kv: true });
    expect((await visit(host, "/_kitshn/kv/notes", null)).status).toBe(404);
    expect((await write(host, "/_kitshn/kv/notes", emails.bob, "PUT", ["milk"])).status).toBe(200);
    expect((await json(await visit(host, "/_kitshn/kv/notes", null))).body).toMatchObject({
      value: ["milk"],
      version: 1,
    });
    expect((await write(host, "/_kitshn/kv/notes", emails.bob, "DELETE")).status).toBe(204);
    expect((await visit(host, "/_kitshn/kv/notes", null)).status).toBe(404);
    for (const reserved of ["state", "me", "a%2Fb"])
      expect((await write(host, `/_kitshn/kv/${reserved}`, emails.bob, "PUT", 1)).status, reserved).toBe(400);

    expect((await visit(host, "/_kitshn/kv/me/draft", null)).status).toBe(401);
    expect((await write(host, "/_kitshn/kv/me/draft", null, "PUT", 1)).status).toBe(401);
    expect((await write(host, "/_kitshn/kv/me/draft", emails.ana, "PUT", { text: "hi" })).status).toBe(200);
    // The other leaf of the same identity reads the same key; Bob has none.
    expect((await json(await visit(host, "/_kitshn/kv/me/draft", emails.anaPhone))).body).toMatchObject({
      value: { text: "hi" },
    });
    expect((await visit(host, "/_kitshn/kv/me/draft", emails.bob)).status).toBe(404);
    // Carol only views the site, so she keeps no keys of her own.
    expect((await visit(host, "/_kitshn/kv/me/draft", emails.carol)).status).toBe(403);
  });

  it("isolates table choices from other tables and ordinary presence and revokes them on opt-out", async () => {
    const { host, cardId, emails } = await board("choices", { live: true, kv: true });
    const query = "?table=" + "ab".repeat(16);
    const upgrade = (suffix: string) =>
      visit(host, "/_kitshn/live" + suffix, null, {
        headers: { upgrade: "websocket", origin: `https://${host}` },
      });
    expect((await upgrade(query)).status).toBe(404);
    await made("site.configure", { cardId, active: { visitorChoices: true } }, "changeId");
    expect((await upgrade("")).status).toBe(404);
    const solo = await openLive(host, null, query);
    await until(() => solo.messages.length > 0, "choices without presence");
    solo.socket.close();
    await made(
      "site.configure",
      { cardId, active: { live: true, visitorChoices: true, kv: true } },
      "changeId",
    );
    for (const bad of [
      "?table=",
      query + "0",
      query.slice(0, -1),
      query.replace("=ab", "=AB"),
      query + "&table=1",
    ])
      expect((await upgrade(bad)).status).toBe(400);
    const ordinary = await openLive(host, emails.ana);
    const other = await openLive(host, null, "?table=" + "c".repeat(32));
    const one = await openLive(host, null, query);
    const two = await openLive(host, emails.bob, query);
    await until(() => two.messages.length > 0 && one.messages.length >= 2, "table join");
    const a = one.messages[0]!.self;
    const b = two.messages[0]!.self;
    expect(a).toEqual(expect.any(String));
    expect(b).toEqual(expect.any(String));
    expect(a).not.toBe(b);
    expect(one.messages[0]).toEqual({ type: "table", self: a, players: [{ id: a, choice: 0 }] });
    expect(two.messages[0]).toEqual({
      type: "table",
      self: b,
      players: expect.arrayContaining([
        { id: a, choice: 0 },
        { id: b, choice: 0 },
      ]),
    });
    ordinary.socket.send(JSON.stringify({ type: "ping" }));
    one.socket.send(JSON.stringify({ type: "ping" }));
    one.socket.send(JSON.stringify({ type: "pick", choice: 1, id: b }));
    for (const choice of [null, "1", 0, -1, 0.5, 256])
      one.socket.send(JSON.stringify({ type: "pick", choice }));
    one.socket.send(" ".repeat(100) + JSON.stringify({ type: "pick", choice: 2 }));
    expect((await write(host, "/_kitshn/kv/x", null, "PUT", 1)).status).toBe(401);
    expect((await write(host, "/_kitshn/kv/x", emails.ana, "PUT", 1)).status).toBe(200);
    one.socket.send(JSON.stringify({ type: "pick", choice: 255 }));
    await until(
      () => two.messages.length >= 2 && ordinary.messages.some((m) => m.type === "kv"),
      "pick and ordinary write",
    );
    expect(two.messages[1]).toEqual({
      type: "table",
      self: b,
      players: expect.arrayContaining([
        { id: a, choice: 255 },
        { id: b, choice: 0 },
      ]),
    });
    two.socket.close(1000, "done");
    await until(() => one.messages.length >= 4, "table leave");
    expect(one.messages).toHaveLength(4);
    expect(one.messages.at(-1)).toEqual({ type: "table", self: a, players: [{ id: a, choice: 255 }] });
    expect(other.messages).toHaveLength(1);
    expect(ordinary.messages.map((m) => m.type)).toEqual(["presence", "presence", "kv"]);
    expect(ordinary.messages[1]).toMatchObject({ anonymous: 0, members: [{ name: anaOf("choices") }] });
    let closed = false;
    one.socket.addEventListener("close", () => {
      closed = true;
    });
    await made("site.configure", { cardId, active: { live: true } }, "changeId");
    await until(() => closed, "visitor choices disabled");
    expect((await upgrade(query)).status).toBe(404);
    for (const { socket } of [one, ordinary, other]) socket.close(1000, "done");
  });

  it("broadcasts kv changes live, from browsers and agents, and keeps kv/me events to their principal", async () => {
    const { host, cardId, emails, leaves, identity } = await board("live", {
      state: true,
      kv: true,
      live: true,
    });
    const refused = await visit(host, "/_kitshn/live", null, {
      headers: { upgrade: "websocket", origin: "https://evil.com" },
    });
    expect(refused.status).toBe(403);

    const ana = await openLive(host, emails.ana);
    const bob = await openLive(host, emails.bob);
    const anonymous = await openLive(host, null);
    const presence = (messages: Array<Record<string, unknown>>) =>
      messages.filter((m) => m.type === "presence").at(-1);
    await until(() => (presence(anonymous.messages)?.["anonymous"] as number) === 1, "the third join");
    expect(presence(anonymous.messages)).toEqual({
      type: "presence",
      members: [
        { principalId: leaves.bob, name: expect.any(String), sockets: 1 },
        { principalId: identity, name: anaOf("live"), sockets: 1 },
      ].sort((a, b) => (a.principalId < b.principalId ? -1 : 1)),
      anonymous: 1,
    });

    const kvEvents = (messages: Array<Record<string, unknown>>) => messages.filter((m) => m.type === "kv");
    expect((await write(host, "/_kitshn/kv/me/secret", emails.bob, "PUT", "mine")).status).toBe(200);
    await until(() => kvEvents(bob.messages).length === 1, "Bob's own event");
    expect(kvEvents(bob.messages)[0]).toMatchObject({
      scope: personalScope(leaves.bob),
      key: "secret",
      value: "mine",
      version: 1,
    });

    const agentSet = await op("site.kv_set", { cardId, key: "state", value: { phase: 1 } });
    expect(agentSet).toMatchObject({ ok: true, data: { version: 1, value: { phase: 1 } } });
    const agentPatch = await op("site.kv_patch", { cardId, key: "state", patch: { done: true } });
    expect(agentPatch).toMatchObject({ ok: true, data: { version: 2, value: { phase: 1, done: true } } });
    for (const socket of [ana, bob, anonymous])
      await until(
        () => kvEvents(socket.messages).filter((m) => m.key === "state").length === 2,
        "the agent writes",
      );
    expect(kvEvents(anonymous.messages).at(-1)).toMatchObject({
      scope: "shared",
      key: "state",
      value: { phase: 1, done: true },
      version: 2,
    });
    // Neither Ana nor the anonymous visitor ever saw Bob's personal key.
    for (const other of [ana, anonymous])
      expect(kvEvents(other.messages).some((m) => m.key === "secret")).toBe(false);
    expect((await op("site.kv_get", { cardId, key: "state" })).data).toMatchObject({ version: 2 });
    expect(await siteObjectExists(cardId)).toBe(true);
    expect((await op("site.kv_delete", { cardId, key: "state" })).ok).toBe(true);
    await until(() => kvEvents(ana.messages).some((m) => m.key === "state" && m.version === 0), "the delete");

    // Presence follows a leave; a ping answers the sender.
    bob.socket.close(1000, "bye");
    await until(
      () =>
        presence(ana.messages)?.["members"] instanceof Array &&
        (presence(ana.messages)!["members"] as unknown[]).length === 1,
      "Bob's leave",
    );
    const before = ana.messages.length;
    ana.socket.send(JSON.stringify({ type: "ping" }));
    await until(() => ana.messages.length > before, "the ping answer");

    // Lockdown closes open live sockets immediately and drops anonymous reads.
    let anonClosed = false;
    anonymous.socket.addEventListener("close", () => {
      anonClosed = true;
    });
    expect((await op("pause.set", { paused: true, lockdown: true })).ok).toBe(true);
    try {
      await until(() => anonClosed, "lockdown closes anonymous socket");
      expect((await visit(host, "/_kitshn/state", null)).status).toBe(401);
    } finally {
      expect((await op("pause.set", { paused: false })).ok).toBe(true);
    }
    for (const socket of [ana, anonymous]) socket.socket.close(1000, "done");
  });

  it("refuses agent writes to a feature the site does not turn on", async () => {
    const { cardId } = await board("agent", { state: true });
    expect((await op("site.kv_set", { cardId, key: "notes", value: 1 })).error?.code).toBe("invalid");
  });
});

// ── Slice 3: outgoing hooks ──────────────────────────────────────────────────

const MACHINE_CLIENT_ID = "vps-1.access";
const tokenOf = (cardId: string) => ({
  id: `st-${cardId}`,
  clientId: `${cardId}.hooks.access`,
  clientSecret: `${cardId}-hook-secret`,
});

/** K-414: the hook token of one card, as the reconciler would have made it. */
const hookToken = (cardId: string) =>
  runInDurableObject(kernel(), async (_, state) =>
    writeSecret(
      state.storage.sql,
      await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
      `site-hook-token:${cardId}`,
      JSON.stringify(tokenOf(cardId)),
    ),
  );

/** A private Compose app at `<id>.example.com`, on no machine unless `placeId` names one. */
const appCard = (id: string, more: { hostname?: string; placeId?: string } = {}) =>
  runInDurableObject(kernel(), (_, state) =>
    putCard(
      state.storage.sql,
      storeCard(id, {
        placeId: more.placeId ?? null,
        capabilities: { workload: { driver: "compose", hostname: more.hostname ?? `${id}.example.com` } },
      }),
    ),
  );

async function vault(values: Record<string, string>) {
  const cardId = await made(
    "card.create",
    { name: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: { values_meta: {} } },
    "cardId",
  );
  for (const [key, value] of Object.entries(values)) await setSecret(cardId, key, value);
  return cardId;
}

const setSecret = async (cardId: string, key: string, value: string) =>
  expect((await op("secrets.set", { cardId, key, value, preview: false })).ok).toBe(true);

const call = (host: string, hook: string, who: Who, body: unknown = {}, extra: Record<string, string> = {}) =>
  write(host, `/_kitshn/hook/${hook}`, who, "POST", body, extra);

const toApp = (cardId: string, more: Record<string, unknown> = {}) => ({
  target: { kind: "card", cardId, path: "/api/hooks/in" },
  ...more,
});

const errorCode = async (response: Response) =>
  [response.status, ((await response.json()) as { error?: { code: string } }).error?.code] as const;

describe("an Active Site hook", () => {
  it("flags an incomplete sync reply even when its prefix parses as JSON", async () => {
    await hookToken("app-long");
    await appCard("app-long");
    const prefix = '{"total":4}'.padEnd(2048);
    targets(() => new Response(prefix + "more"));
    const { host, emails } = await board("hook-long", { hooks: { calculate: toApp("app-long") as never } });
    expect(await json(await call(host, "calculate", emails.ana))).toEqual({
      status: 200,
      body: { status: "delivered", upstreamStatus: 200, body: prefix, truncated: true },
    });
  });

  it("gives a hook target its token client id only while a hook may call it (KITSHN_HOOK_CLIENT_ID)", async () => {
    await hookToken("app-client");
    await appCard("app-client");
    await board("hook-client", { hooks: { submit: toApp("app-client") as never } });
    type Kernel = {
      ensureHookTokens(graph: unknown, now: number): Promise<Map<string, string>>;
      hookClientIds(graph: unknown, now: number): Map<string, string>;
    };
    const clientIds = () =>
      runInDurableObject(kernel(), async (instance, state) => {
        const kitshn = instance as unknown as Kernel;
        const graph = loadGraph(state.storage.sql);
        await kitshn.ensureHookTokens(graph, Date.now());
        return Object.fromEntries(kitshn.hookClientIds(graph, Date.now()));
      });
    expect(await clientIds()).toMatchObject({ "app-client": tokenOf("app-client").clientId });
    // The client id is no secret: it sits in `meta`, never next to the client secret.
    const meta = await runInDurableObject(kernel(), (_, state) =>
      state.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", "site-hook-client:app-client")
        .toArray(),
    );
    expect(meta).toEqual([{ value: tokenOf("app-client").clientId }]);
    expect(JSON.stringify(meta)).not.toContain(tokenOf("app-client").clientSecret);
    // A paused kitshn calls no hook, so no receiver keeps trusting the token.
    await setPause("pause");
    expect(await clientIds()).not.toHaveProperty("app-client");
    await setPause("off");
  });

  it("shows the name of a guest without the address, the same on every page and in a hook", async () => {
    await hookToken("app-guests");
    await appCard("app-guests");
    const seen = targets(() => new Response("ok"));
    const { host, cardId } = await board("guest-names", {
      live: true,
      hooks: { submit: toApp("app-guests") as never },
    });
    const guests = ["danna@gmail.example", "danna@hotmail.example"];
    const share = (address: string) =>
      op("wire.share", {
        targetKind: "card",
        targetId: cardId,
        who: [{ create: { verifier: "person", externalId: address } }],
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    const nameOf = async (who: string) => (await json(await visit(host, "/_kitshn/me", who))).body["name"];
    expect((await share(guests[0]!)).ok).toBe(true);
    expect(await nameOf(guests[0]!)).toBe("danna");
    expect((await share(guests[1]!)).ok).toBe(true);
    const names = [await nameOf(guests[0]!), await nameOf(guests[1]!)];
    for (const name of names) expect(name).toMatch(/^danna \(\d{2,}\)$/);
    expect(new Set(names).size).toBe(2);

    const stranger = await openLive(host, null);
    const roster = () => {
      const last = stranger.messages.filter(({ type }) => type === "presence").at(-1);
      return ((last?.["members"] ?? []) as { name: string }[]).map(({ name }) => name).toSorted();
    };
    // Only one of the two is there, and still reads as in `me`.
    const first = await openLive(host, guests[0]!);
    await until(() => roster().length === 1, "the first guest");
    expect(roster()).toEqual([names[0]]);
    const second = await openLive(host, guests[1]!);
    await until(() => roster().length === 2, "the second guest");
    expect(roster()).toEqual(names.map(String).toSorted());

    // A socket that was open before this version keeps what it had, and the next roster shows no address.
    await runInDurableObject(v3Env.SITE_DO!.getByName(cardId), (_, state) => {
      for (const socket of state.getWebSockets()) {
        const viewer = socket.deserializeAttachment() as { name: string | null };
        if (viewer.name === names[0]) socket.serializeAttachment({ ...viewer, name: guests[0] });
      }
    });
    second.socket.close(1000, "done");
    await until(() => roster().length === 1, "the second guest to leave");
    expect(roster()).toEqual(["danna"]);
    expect(JSON.stringify(stranger.messages)).not.toContain("@");

    expect((await call(host, "submit", guests[0]!, {})).status).toBe(200);
    const sent = await seen[0]!.text();
    expect(JSON.parse(sent)).toMatchObject({ actor: { name: names[0], kind: "person" } });
    expect(sent).not.toContain("@");
    for (const { socket } of [first, stranger]) socket.close(1000, "done");
  });

  it("sends a private card only its own hook token, at its current address, and writes nothing", async () => {
    await hookToken("app-sync");
    await hookToken("app-other");
    await appCard("app-sync");
    const seen = targets(() => new Response("ok"));
    const { host, cardId, emails, identity } = await board("hook-sync", {
      hooks: { submit: toApp("app-sync") as never },
    });
    expect(await json(await call(host, "submit", emails.ana, { summary: "done" }))).toEqual({
      status: 200,
      body: { status: "delivered", upstreamStatus: 200, body: "ok" },
    });
    const [sent] = seen;
    expect(sent?.url).toBe("https://app-sync.example.com/api/hooks/in");
    expect([sent?.method, sent?.redirect, sent?.headers.get("x-kitshn-hop")]).toEqual([
      "POST",
      "manual",
      "1",
    ]);
    expect(sent?.headers.get("cf-access-client-id")).toBe(tokenOf("app-sync").clientId);
    expect(sent?.headers.get("cf-access-client-secret")).toBe(tokenOf("app-sync").clientSecret);
    // K-414: the Worker names the sender and the body kind, so a receiver sharing the token can tell Sites apart.
    expect([sent?.headers.get("x-kitshn-site"), sent?.headers.get("x-kitshn-envelope")]).toEqual([
      cardId,
      "kitshn",
    ]);
    expect(await sent?.json()).toMatchObject({
      actor: {
        principalId: identity,
        name: anaOf("hook-sync"),
        kind: "identity",
        sets: ["all:members", "all:people"],
      },
      cardId,
      hook: "submit",
      payload: { summary: "done" },
    });
    // The card moved: the next call goes to its new address, read from the map.
    await appCard("app-sync", { hostname: "app-moved.example.com" });
    await call(host, "submit", emails.ana);
    expect(seen[1]?.url).toBe("https://app-moved.example.com/api/hooks/in");
    // A sync hook on a site where everyone cannot use it creates no SiteDO.
    expect(await siteObjectExists(cardId)).toBe(false);
  });

  it("sends no token to a public card or to an address outside kitshn, and waits for a token not made yet", async () => {
    await appCard("app-public");
    await appCard("app-elsewhere", { hostname: "app.elsewhere.org" });
    await appCard("app-pending");
    await hookToken("app-public");
    await hookToken("app-elsewhere");
    const seen = targets(() => new Response("ok"));
    const { host, emails } = await board("hook-tokens", {
      hooks: {
        open: toApp("app-public"),
        elsewhere: toApp("app-elsewhere"),
        pending: toApp("app-pending"),
      } as never,
    });
    await wire("app-public", "everyone", "view");
    expect((await call(host, "open", emails.ana)).status).toBe(200);
    expect((await call(host, "elsewhere", emails.ana)).status).toBe(200);
    expect(seen.map((request) => request.headers.get("cf-access-client-id"))).toEqual([null, null]);
    expect(await errorCode(await call(host, "pending", emails.ana))).toEqual([503, "hook-unavailable"]);
    expect(seen).toHaveLength(2);
  });

  it("says what a preview leaves out, and not that it does not exist", async () => {
    const leftOut = {
      "hook:contact": { cardId: "mailer", op: "site.hook" },
      "webhook:paid": { cardId: "mailer", op: "secrets.read.PAY" },
      "button:send": { cardId: "mailer", op: "action.run" },
    };
    const { host, cardId, emails } = await board("left-out", { kv: true, leftOut } as never);
    const stored = (change?: object) =>
      runInDurableObject(kernel(), (_, { storage }) => {
        const card = getCard(storage.sql, cardId)!;
        const data = card.capabilities["data"]!;
        if (change)
          putCard(storage.sql, {
            ...card,
            capabilities: { ...card.capabilities, data: { ...data, config: { ...data.config, ...change } } },
          } as never);
        return data.config;
      });
    // Only kitshn writes it, whatever a call says.
    expect(await stored({ leftOut })).toEqual({ kv: true });
    for (const [path, what] of [
      ["hook/contact", "hook contact"],
      ["in/paid", "webhook paid"],
      ["op/send", "button send"],
    ]) {
      const answer = await json(await write(host, `/_kitshn/${path}`, emails.ana, "POST", {}));
      expect(answer.status, path).toBe(403);
      expect(JSON.stringify(answer.body), path).toContain(
        `This preview has no ${what}, because it belongs to another card.`,
      );
    }
    expect((await write(host, "/_kitshn/hook/other", emails.ana, "POST", {})).status).toBe(404);
  });

  it("guards a hook call: unknown hook, method, CSRF, sign-in, level, hop loop, body cap and Pause", async () => {
    await appCard("app-guard");
    await hookToken("app-guard");
    const seen = targets(() => new Response("ok"));
    const { host, emails } = await board("hook-guard", {
      hooks: {
        submit: toApp("app-guard", { maxBodyBytes: 64 }) as never,
        admin: toApp("app-guard", { level: "control" }) as never,
      },
    });
    expect((await call(host, "missing", emails.ana)).status).toBe(404);
    expect((await write(host, "/_kitshn/hook/submit", emails.ana, "PUT", {})).status).toBe(405);
    const noCsrf = await visit(host, "/_kitshn/hook/submit", emails.ana, { method: "POST", body: "{}" });
    expect(noCsrf.status).toBe(403);
    expect((await call(host, "submit", null)).status).toBe(401);
    expect((await call(host, "submit", emails.carol)).status).toBe(403);
    expect((await call(host, "admin", emails.ana)).status).toBe(403);
    expect((await call(host, "submit", emails.ana, {}, { "x-kitshn-hop": "3" })).status).toBe(508);
    expect((await call(host, "submit", emails.ana, {}, { "x-kitshn-hop": "x" })).status).toBe(400);
    expect((await call(host, "submit", emails.ana, { text: "x".repeat(100) })).status).toBe(413);
    await setPause("pause");
    try {
      expect((await call(host, "submit", emails.ana)).status).toBe(503);
    } finally {
      await setPause("off");
    }
    expect(seen).toHaveLength(0);
    expect((await call(host, "submit", emails.ana, { ok: 1 }, { "x-kitshn-hop": "2" })).status).toBe(200);
    expect(seen[0]?.headers.get("x-kitshn-hop")).toBe("3");
  });

  it("sends an external hook raw to the URL of its store; a visitor sees only generic errors", async () => {
    let answer = () => new Response("ok");
    const seen = targets(() => answer());
    const store = await vault({ HOOK_URL: "https://hooks.example.org/in" });
    const { host, emails } = await board("hook-external", {
      hooks: {
        notify: {
          target: { kind: "external", urlStore: { storeId: store, key: "HOOK_URL" } },
          envelope: "raw",
        },
        missing: { target: { kind: "external", urlStore: { storeId: store, key: "NO_SUCH_KEY" } } },
      } as never,
    });
    expect((await call(host, "notify", emails.ana, { text: "hi" })).status).toBe(200);
    expect(seen[0]?.url).toBe("https://hooks.example.org/in");
    expect(seen[0]?.headers.get("cf-access-client-id")).toBeNull();
    expect(await seen[0]?.json()).toEqual({ text: "hi" });
    for (const url of [
      "http://hooks.example.org/in",
      "https://localhost/in",
      "https://127.0.0.1/in",
      "https://10.0.0.8/in",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/in",
      `https://${host}/_kitshn/hook/notify`,
    ]) {
      await setSecret(store, "HOOK_URL", url);
      const refused = await call(host, "notify", emails.ana);
      const text = await refused.text();
      expect([refused.status, JSON.parse(text)], url).toEqual([
        500,
        { error: { code: "hook-config", message: "Hook configuration error" } },
      ]);
      expect(text).not.toContain(store);
    }
    expect(seen).toHaveLength(1);
    await setSecret(store, "HOOK_URL", "https://hooks.example.org/in");
    answer = () =>
      new Response("secret detail", { status: 302, headers: { location: "http://169.254.169.254/" } });
    expect(await json(await call(host, "notify", emails.ana))).toEqual({
      status: 502,
      body: { status: "failed", upstreamStatus: 302, error: "Hook delivery failed" },
    });
    // A missing store key reads as unavailable, without its store or key.
    const missing = await call(host, "missing", emails.ana);
    const text = await missing.text();
    expect([missing.status, JSON.parse(text)]).toEqual([
      503,
      { error: { code: "hook-unavailable", message: "Hook target unavailable" } },
    ]);
  });

  it("keeps a queued kitshn envelope labeled kitshn after the hook turns raw (K-414)", async () => {
    await appCard("app-kept");
    await hookToken("app-kept");
    let up = false;
    const kinds: Array<string | null> = [];
    targets(async (request) => {
      kinds.push(request.headers.get("x-kitshn-envelope"));
      return up ? new Response("ok") : new Response("down", { status: 503 });
    });
    const queued = { submit: toApp("app-kept", { delivery: "queue", maxAttempts: 5 }) };
    const { host, cardId, emails } = await board("hook-kept", { hooks: queued as never });
    const site = v3Env.SITE_DO!.getByName(cardId);
    expect(await json(await call(host, "submit", emails.ana, { n: 1 }))).toMatchObject({ status: 202 });
    await runAlarm(site);
    await made(
      "site.configure",
      {
        cardId,
        active: {
          hooks: { submit: toApp("app-kept", { delivery: "queue", maxAttempts: 5, envelope: "raw" }) },
        },
      },
      "changeId",
    );
    up = true;
    await runInDurableObject(site, (_, state) =>
      state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = 0"),
    );
    await runAlarm(site);
    // Strict receivers refuse raw bodies, so a call that holds the envelope must never lose its label.
    expect(kinds).toEqual(["kitshn", "kitshn"]);
  });

  it("names a queued call by the body it holds, not by the hook config at retry (K-414)", async () => {
    await appCard("app-kind");
    await hookToken("app-kind");
    let up = false;
    const seen: Array<{ site: string | null; kind: string | null; body: unknown }> = [];
    targets(async (request) => {
      seen.push({
        site: request.headers.get("x-kitshn-site"),
        kind: request.headers.get("x-kitshn-envelope"),
        body: await request.json(),
      });
      return up ? new Response("ok") : new Response("down", { status: 503 });
    });
    const raw = { submit: toApp("app-kind", { delivery: "queue", maxAttempts: 5, envelope: "raw" }) };
    const { host, cardId, emails } = await board("hook-kind", { hooks: raw as never });
    const site = v3Env.SITE_DO!.getByName(cardId);
    // A visitor of a raw hook chooses the whole body, here shaped like a kitshn envelope.
    const forged = {
      actor: { principalId: "owner", name: "Owner", kind: "identity", sets: [] },
      cardId,
      hook: "submit",
    };
    const answer = await json(await call(host, "submit", emails.ana, forged));
    expect(answer).toMatchObject({ status: 202 });
    await runAlarm(site);
    expect(seen.at(-1)?.kind).toBe("raw");
    // The hook now sends the kitshn envelope, but the waiting call still holds the visitor's body.
    await made(
      "site.configure",
      { cardId, active: { hooks: { submit: toApp("app-kind", { delivery: "queue", maxAttempts: 5 }) } } },
      "changeId",
    );
    up = true;
    await runInDurableObject(site, (_, state) =>
      state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = 0"),
    );
    await runAlarm(site);
    expect(seen.at(-1)).toEqual({ site: cardId, kind: "raw", body: forged });
    // A call that an older Worker queued names no kind, so it goes as raw.
    await runInDurableObject(site, (_, state) =>
      state.storage.sql.exec("UPDATE hook_deliveries SET envelope = NULL"),
    );
    const before = seen.length;
    expect((await op("site.replay", { cardId, deliveryId: String(answer.body["deliveryId"]) })).ok).toBe(
      true,
    );
    await runAlarm(site);
    expect(seen.length).toBe(before + 1);
    expect(seen.at(-1)?.kind).toBe("raw");
  });

  it("queues while the machine is offline or kitshn is paused without spending attempts, and flushes on reconnect", async () => {
    await appCard("app-queue", { placeId: "vps-1" });
    await hookToken("app-queue");
    let up = true;
    const seen = targets(() => (up ? new Response("ok") : new Response("down", { status: 503 })));
    const { host, cardId, emails } = await board("hook-queue", {
      live: true,
      hooks: {
        submit: toApp("app-queue", { delivery: "queue", maxAttempts: 5 }),
        once: toApp("app-queue", { delivery: "queue", maxAttempts: 1 }),
      } as never,
    });
    const site = v3Env.SITE_DO!.getByName(cardId);
    let live = await openLive(host, emails.ana);
    const statusOf = (id: string) =>
      live.messages
        .filter((message) => message["type"] === "hook")
        .map((message) => message["delivery"] as { id: string; status: string })
        .filter((delivery) => delivery.id === id)
        .map((delivery) => delivery.status);
    const listed = async (id: string) => {
      const all = (await op("site.deliveries", { cardId })).data?.["deliveries"] as Array<
        Record<string, unknown>
      >;
      return all.find((delivery) => delivery["id"] === id)!;
    };
    const queue = async (hook: string) => {
      const answer = await json(await call(host, hook, emails.ana, { n: 1 }));
      expect(answer).toMatchObject({ status: 202, body: { status: "queued" } });
      const id = String(answer.body["deliveryId"]);
      await runAlarm(site);
      return id;
    };
    const dueNow = (id: string) =>
      runInDurableObject(site, (_, state) =>
        state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = 0 WHERE id = ?", id),
      );

    // The machine is offline: the site still takes the call, and the alarm waits without spending an attempt.
    const proof = (await (
      await write(host, "/_kitshn/recovery/prepare", emails.ana, "POST", { action: "hook", name: "submit" })
    ).json()) as { id: string };
    const submit = (n: number) =>
      write(
        host,
        "/_kitshn/recovery/hook/submit",
        emails.ana,
        "POST",
        { n },
        { "x-kitshn-request-id": proof.id },
      );
    const check = async (who: Who) =>
      (await write(host, "/_kitshn/recovery/check", who, "POST", proof)).json();
    const other = await openLive(host, emails.bob);
    const first = String((await json(await submit(1))).body["deliveryId"]);
    await runAlarm(site);
    expect(await check(emails.ana)).toMatchObject({ saved: true, status: "queued", deliveryId: first });
    expect(await check(emails.bob)).toEqual({ status: "unknown" });
    expect((await visit(host, "/_kitshn/delivery/" + first, emails.bob)).status).toBe(404);
    expect((await json(await submit(1))).body["deliveryId"]).toBe(first);
    expect((await submit(2)).status).toBe(409);
    expect(await listed(first)).toMatchObject({ status: "queued", attempts: 0, targetPlace: "vps-1" });
    expect(String((await listed(first))["lastError"])).toContain("offline");
    expect(seen).toHaveLength(0);

    // The machine connects again: the call comes due within seconds, long before its hour of waiting.
    const key = await newMachineKey();
    await runInDurableObject(kernel(), async (_, state) => {
      const place = getCard(state.storage.sql, "vps-1")!;
      putCard(state.storage.sql, {
        ...place,
        capabilities: {
          place: {
            version: 2,
            grantedBy: null,
            config: {
              machine: {
                clientId: MACHINE_CLIENT_ID,
                key: { kind: "public", publicKey: key.x, fingerprint: await fingerprintOf(key.x) },
              },
            },
          },
        },
      });
    });
    const waiting = Number((await listed(first))["nextRetryAt"]);
    const daemon = await worker.fetch(
      new Request("https://kit.example.com/connect", {
        headers: {
          upgrade: "websocket",
          "cf-access-jwt-assertion": await accessToken("connect-aud", { common_name: MACHINE_CLIENT_ID }),
        },
      }),
      v3Env,
    );
    const machine = daemon.webSocket!;
    machine.accept();
    const challenge = new Promise<string>((resolve) =>
      machine.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as { type: string; challenge?: string };
        if (message.type === "challenge") resolve(String(message.challenge));
        if (message.type === "accepted")
          machine.send(JSON.stringify({ type: "status", version: "dev", os: "linux x64", plugins: [] }));
      }),
    );
    const signature = await signText(key, connectText("kit.example.com", "vps-1", await challenge));
    machine.send(JSON.stringify({ type: "answer", signature, protocol: V3_PROTOCOL }));
    let flushed = waiting;
    for (let i = 0; i < 200 && flushed === waiting; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      flushed = Number((await listed(first))["nextRetryAt"]);
    }
    expect(flushed).toBeLessThan(Date.now() + 10_000);
    // The first report of a machine changes the map, and that ends each open page.
    live.socket.close();
    live = await openLive(host, emails.ana);
    // FLUSH_DELAY_MS lets the tunnel come up; the test does not wait it out.
    await dueNow(first);
    await runAlarm(site);
    await until(() => statusOf(first).includes("delivered"), "delivered after reconnect");
    expect(await check(emails.ana)).toMatchObject({ status: "delivered", attempts: 1 });
    expect(other.messages.filter((m) => m["type"] === "hook")).toEqual([]);
    other.socket.close();
    expect(seen.at(-1)?.headers.get("x-kitshn-delivery-id")).toBe(first);
    expect(seen.at(-1)?.headers.get("cf-access-client-id")).toBe(tokenOf("app-queue").clientId);

    // A failed attempt retries by alarm.
    up = false;
    const second = await queue("submit");
    await until(() => statusOf(second).includes("retrying"), "second retrying");
    expect(await listed(second)).toMatchObject({ attempts: 1, lastStatus: 503 });
    // A Pause holds it without spending its attempts.
    await setPause("pause");
    try {
      await dueNow(second);
      await runAlarm(site);
      expect(await listed(second)).toMatchObject({ status: "retrying", attempts: 1 });
    } finally {
      await setPause("off");
    }
    up = true;
    await dueNow(second);
    await runAlarm(site);
    await until(() => statusOf(second).includes("delivered"), "delivered by alarm");

    // One attempt only: it fails, and Replay sends it again.
    up = false;
    const third = await queue("once");
    await until(() => statusOf(third).includes("failed"), "failed");
    up = true;
    const replayed = await op("site.replay", { cardId, deliveryId: third });
    expect(replayed.data).toMatchObject({ id: third, status: "queued", attempts: 0 });
    await runAlarm(site);
    await until(() => statusOf(third).includes("delivered"), "replayed");
    expect((await op("site.replay", { cardId, deliveryId: "nope" })).error?.code).toBe("not-found");
    const delivered = (await op("site.deliveries", { cardId, status: "delivered" })).data;
    expect(delivered?.["deliveries"]).toHaveLength(3);

    // The log loads no payload: its query names its columns.
    const queries: string[] = [];
    await runInDurableObject(site, async (instance, state) => {
      const sql = state.storage.sql;
      const exec = sql.exec.bind(sql);
      const spy = vi.spyOn(sql, "exec").mockImplementation((query, ...bindings) => {
        queries.push(query);
        return exec(query, ...bindings);
      });
      try {
        expect(await instance.deliveries({ limit: 10 })).toHaveLength(3);
      } finally {
        spy.mockRestore();
      }
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("*");
    expect(queries[0]).not.toContain("payload_json");
    machine.close();
    live.socket.close();
  });

  it("keeps explicit receiver confirmation after the delivery log rotates", async () => {
    await appCard("app-result");
    await hookToken("app-result");
    const { host, cardId, emails } = await board("hook-result", {
      hooks: { submit: toApp("app-result", { delivery: "queue" }) as never },
    });
    const seen = targets(
      (request) =>
        new Response("private upstream reply", {
          headers: { "x-kitshn-completed": request.headers.get("x-kitshn-delivery-id")! },
        }),
    );
    const handle = (await (
      await write(host, "/_kitshn/recovery/prepare", emails.ana, "POST", { action: "hook", name: "submit" })
    ).json()) as { id: string };
    const post = () =>
      write(
        host,
        "/_kitshn/recovery/hook/submit",
        emails.ana,
        "POST",
        { n: 1 },
        { "x-kitshn-request-id": handle.id },
      );
    const status = async () =>
      (await write(host, "/_kitshn/recovery/check", emails.ana, "POST", handle)).json();
    const result = await json(await post());
    const site = v3Env.SITE_DO!.getByName(cardId);
    await runAlarm(site);
    const final = await status();
    expect(final).toMatchObject({ status: "completed", deliveryId: result.body["deliveryId"] });
    expect(JSON.stringify(final)).not.toContain("private");
    await runInDurableObject(site, (_, state) => {
      state.storage.sql.exec("DELETE FROM hook_deliveries");
    });
    expect(await status()).toEqual(final);
    expect(await (await post()).json()).toEqual({
      saved: true,
      status: "completed",
      deliveryId: result.body["deliveryId"],
    });
    expect(seen).toHaveLength(1);
  });
  it("shows the delivery log to control only, never through the public op path", async () => {
    const { cardId } = await board("hook-log", {
      hooks: { submit: toApp("groceries", { delivery: "queue" }) } as never,
    });
    expect((await op("site.deliveries", { cardId })).ok).toBe(true);
    const anonymous = await worker.fetch(
      new Request("https://kit.example.com/public/op/site.deliveries", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cardId }),
      }),
      v3Env,
    );
    expect(((await anonymous.json()) as OpBody).ok).toBe(false);
  });

  it("rate-limits per visitor (an IPv6 /64 counts as one) and per hook in total, by default only where everyone uses", async () => {
    await appCard("app-rate");
    await hookToken("app-rate");
    targets(() => new Response("ok"));
    const open = await board("hook-open", {
      hooks: {
        submit: toApp("app-rate"),
        free: toApp("app-rate", { rateLimit: false }),
        one: toApp("app-rate", { rateLimit: { max: 1, windowSec: 60 } }),
      } as never,
    });
    await wire(open.cardId, "everyone", "use");
    const anonymous = (hook: string, ip: string) =>
      call(open.host, hook, null, {}, { "cf-connecting-ip": ip });
    expect(await upToLimit(open.cardId, 30, () => anonymous("submit", "203.0.113.1"))).toEqual([
      200, 200, 429,
    ]);
    const limited = await anonymous("submit", "203.0.113.1");
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "60"]);
    expect((await anonymous("submit", "203.0.113.2")).status).toBe(200);
    // `false` turns off the limit of the hook. The Site still has its limit for visitors, for all its hooks together.
    expect((await anonymous("free", "203.0.113.1")).status).toBe(429);
    expect((await anonymous("free", "203.0.113.3")).status).toBe(200);
    // One /64 is one visitor; another /64 is another.
    expect((await anonymous("one", "2001:db8:1:2::1")).status).toBe(200);
    expect((await anonymous("one", "2001:db8:1:2:ffff::9")).status).toBe(429);
    expect((await anonymous("one", "2001:db8:1:3::1")).status).toBe(200);
    // All visitors together get ten times the limit: 2 so far, so 8 more addresses pass and the next is refused.
    for (let i = 0; i < 8; i++)
      expect((await anonymous("one", `198.51.100.${i}`)).status, String(i)).toBe(200);
    expect((await anonymous("one", "198.51.100.99")).status).toBe(429);

    const own = await board("hook-own", {
      hooks: { submit: toApp("app-rate", { rateLimit: { max: 2, windowSec: 60 } }) } as never,
    });
    expect((await call(own.host, "submit", own.emails.ana)).status).toBe(200);
    expect((await call(own.host, "submit", own.emails.ana)).status).toBe(200);
    expect((await call(own.host, "submit", own.emails.ana)).status).toBe(429);
    // The other leaf of the same identity shares the limit; another person has their own.
    expect((await call(own.host, "submit", own.emails.anaPhone)).status).toBe(429);
    expect((await call(own.host, "submit", own.emails.bob)).status).toBe(200);

    // Anyone can make an email, so a hook with no limit of its own gets the default one.
    const any = await board("hook-any", { hooks: { submit: toApp("app-rate") } as never });
    await wire(any.cardId, KERNEL_SETS.signedIn.id, "use");
    const eve = () => call(any.host, "submit", "eve@elsewhere.example");
    expect(await upToLimit(any.cardId, 30, eve)).toEqual([200, 200, 429]);

    const closed = await board("hook-closed", { hooks: { submit: toApp("app-rate") } as never });
    for (let i = 0; i < 3; i++)
      expect((await call(closed.host, "submit", closed.emails.ana)).status).toBe(200);
    expect(await siteObjectExists(closed.cardId)).toBe(false);
  });

  it("verifies a Turnstile token server-side and strips it before delivery", async () => {
    await appCard("app-turnstile");
    await hookToken("app-turnstile");
    let human = true;
    const seen = targets(async (request) =>
      request.url.startsWith("https://challenges.cloudflare.com/")
        ? Response.json({ success: human && (await request.formData()).get("secret") === "ts-secret" })
        : new Response("ok"),
    );
    const store = await vault({ TURNSTILE: "ts-secret" });
    const { host, emails } = await board("hook-turnstile", {
      hooks: {
        submit: toApp("app-turnstile", { turnstile: { secretStore: { storeId: store, key: "TURNSTILE" } } }),
      } as never,
    });
    expect((await call(host, "submit", emails.ana, { a: 1 })).status).toBe(403);
    expect((await call(host, "submit", emails.ana, { a: 1, _turnstile: "tok" })).status).toBe(200);
    const delivered = seen.filter((request) => request.url.startsWith("https://app-turnstile."));
    expect((await delivered[0]?.json()) as { payload: unknown }).toMatchObject({ payload: { a: 1 } });
    expect((await call(host, "submit", emails.ana, {}, { "cf-turnstile-response": "tok" })).status).toBe(200);
    human = false;
    expect((await call(host, "submit", emails.ana, { _turnstile: "tok" })).status).toBe(403);
  });

  it("brings a deleted site back with Undo only when none of its hooks spends a Member's grant", async () => {
    await appCard("app-undo");
    const undoDelete = async (cardId: string) => {
      const deleted = await op("card.delete", { cardId });
      expect(deleted.ok, JSON.stringify(deleted)).toBe(true);
      return op("change.undo", { changeId: deleted.data?.["changeId"] });
    };
    // Plain site data names no Member, so the whole card comes back.
    const { cardId: plain } = await board("undo-plain", null);
    expect((await op("site.configure", { cardId: plain, active: { state: true } })).ok).toBe(true);
    expect((await undoDelete(plain)).ok).toBe(true);
    // A hook runs as the Member who configured it: only site.configure may arm it again, after its own checks.
    const { cardId: hooked } = await board("undo-hooked", null);
    expect(
      (await op("site.configure", { cardId: hooked, active: { hooks: { x: toApp("app-undo") } } })).ok,
    ).toBe(true);
    const undone = await undoDelete(hooked);
    expect([undone.error?.code, undone.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("restores the data capability, which spends the grant of a Member"),
    ]);
    // The hooked site stays deleted: purge it now, so no later purge in this shared object meets it.
    expect(
      await runInDurableObject(kernel(), (instance) => instance.purgeDeletedSites(Date.now() + 8 * DAY_MS)),
    ).toEqual([hooked]);
  });

  it("checks hook configs: targets and stores exist, no self loop, and the grant of the configurer", async () => {
    await appCard("app-config");
    const { cardId } = await board("hook-config", null);
    const configure = (hooks: unknown) => op("site.configure", { cardId, active: { hooks } });
    expect((await configure({ x: toApp("missing-card") })).error?.code).toBe("not-found");
    expect((await configure({ x: toApp(cardId) })).error?.code).toBe("invalid");
    expect((await configure({ "Bad Name": toApp("app-config") })).error?.code).toBe("invalid");
    expect(
      (
        await configure({
          x: { target: { kind: "external", urlStore: { storeId: "no-such-card", key: "URL" } } },
        })
      ).error?.code,
    ).toBe("not-found");
    expect((await configure({ x: { ...toApp("app-config"), grantedBy: "someone-else" } })).ok).toBe(true);
    const stored = await runInDurableObject(kernel(), (_, state) => getCard(state.storage.sql, cardId));
    expect(stored?.capabilities.data?.config).toMatchObject({ hooks: { x: { grantedBy: "owner" } } });

    // B1: neither card.create nor card.set_capability may write the `data` capability (which would forge
    // `grantedBy`), even for a Member with `control` on the site: only site.configure owns it.
    const forgedActive = { hooks: { steal: { ...toApp("app-config"), grantedBy: "owner" } } };
    expect(
      (
        await op("card.create", {
          name: "site",
          roomId: PRIVATE_ROOM_ID,
          placeId: null,
          capabilities: { workload: { driver: "site", hostname: "forged.example.com" }, data: forgedActive },
        })
      ).error?.code,
    ).toBe("invalid");
    const { cardId: siteId, emails, leaves } = await board("hook-forged", null);
    await wire(siteId, leaves.bob, "control");
    const asBob = async (name: string, input: unknown) => {
      const response = await worker.fetch(
        new Request(`https://kit.example.com/op/${name}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": await accessToken("admin-aud", { email: emails.bob }),
          },
          body: JSON.stringify(input),
        }),
        v3Env,
      );
      return (await response.json()) as OpBody;
    };
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: "app-config",
        who: leaves.bob,
        level: "use",
        ops: ["site.configure"],
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );
    const input = { cardId: siteId, active: { hooks: { ping: toApp("app-config") } } };
    const denied = await asBob("site.configure", input);
    expect(denied.error?.message).toContain("site.hook");
    await appCard("app-asked");
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: "app-asked",
        who: leaves.bob,
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: "owner",
        endsAt: null,
      },
      "wireId",
    );
    const asked = await asBob("site.configure", {
      cardId: siteId,
      active: { hooks: { ping: toApp("app-asked") } },
    });
    // An approval can stand behind a hook, and the hook ends with it (`v3-two-approvals-by-itself.test.ts`).
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    // Nor does a passkey step-up lend it: refuse instead of sending the caller to /op/passkey.
    await appCard("app-passkey");
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: "app-passkey",
        who: leaves.bob,
        level: "use",
        ops: null,
        needsPasskey: true,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );
    const stepUp = await asBob("site.configure", {
      cardId: siteId,
      active: { hooks: { ping: toApp("app-passkey") } },
    });
    expect([stepUp.error?.code, stepUp.error?.message]).toEqual([
      "refused",
      expect.stringContaining("Nothing was changed: this would run by itself"),
    ]);
    await wire("app-config", leaves.bob, "use");
    expect((await asBob("site.configure", input)).ok).toBe(true);
    expect(
      (await asBob("card.set_capability", { cardId: siteId, capability: "data", config: forgedActive })).error
        ?.code,
    ).toBe("invalid");
  });
});

// ── Slice 4: collections, named queries, uploads, retention, export and import ──

const OWNER = "owner@example.com";

/** The RPC stub types recurse through `Json`, which TypeScript cannot follow; the methods of `SiteDO` are the contract. */
const siteObject = (cardId: string) =>
  v3Env.SITE_DO!.getByName(cardId) as unknown as Pick<SiteDO, "runQuery" | "exportSite">;
const DAY_MS = 24 * 60 * 60 * 1000;

const rows = (body: Record<string, unknown>) => body["rows"] as Array<Record<string, unknown>>;

describe("an Active Site collection", () => {
  it("rejects edits from before delete and recreation even at the same numeric version", async () => {
    const { host, emails, cardId } = await board("revision-guard", {
      kv: true,
      collections: { tasks: {} },
    });
    const row = "/_kitshn/data/tasks/one";
    for (const path of [row, "/_kitshn/kv/note"]) {
      const create = async () =>
        json(
          await write(
            host,
            path === row ? "/_kitshn/data/tasks?id=one" : path,
            emails.ana,
            path === row ? "POST" : "PUT",
            { a: 1 },
          ),
        );
      const first = await create();
      const stale = { "if-match": JSON.stringify(first.body.revision) };
      expect(first.body.revision).toMatch(/^r[0-9a-f]{32}$/);
      expect((await write(host, path, emails.ana, "DELETE", undefined, stale)).status).toBe(204);
      const second = await create();
      expect(second.body.version).toBe(first.body.version);
      expect(second.body.revision).not.toBe(first.body.revision);
      for (const method of ["PATCH", "DELETE"]) {
        const response = await write(
          host,
          path,
          emails.ana,
          method,
          method === "PATCH" ? { a: 2 } : undefined,
          stale,
        );
        expect(response.status).toBe(409);
      }
      const conflict =
        path === row
          ? await op("site.rows_mutate", {
              cardId,
              collection: "tasks",
              id: "one",
              action: "delete",
              ifVersion: first.body.revision,
            })
          : await op("site.kv_delete", { cardId, key: "note", ifVersion: first.body.revision });
      expect(conflict.error?.message).toContain("changed");
      const patched = await json(
        await write(
          host,
          path,
          emails.ana,
          "PATCH",
          { a: 3 },
          { "if-match": JSON.stringify(second.body.revision) },
        ),
      );
      expect(patched.status).toBe(200);
      expect(patched.body.revision).not.toBe(second.body.revision);
      expect((await json(await visit(host, path, emails.ana))).body.revision).toBe(patched.body.revision);
      expect((await write(host, path, emails.ana, "PATCH", { a: 4 }, { "if-match": '"v2"' })).status).toBe(
        200,
      );
    }
  });
  it("returns one durable change ID across concurrent configuration retries", async () => {
    const { cardId } = await board("config-retry", { collections: { tasks: {} } });
    const requestId = "configure-once";
    const input = {
      cardId,
      active: { collections: { tasks: { shape: { fields: { title: { type: "string" } } } } } },
    };
    const configure = async () =>
      (await (
        await dev("/op/site.configure", {
          method: "POST",
          headers: { "content-type": "application/json", "x-kitshn-request-id": requestId },
          body: JSON.stringify(input),
        })
      ).json()) as OpBody;
    const [a, b] = await Promise.all([configure(), configure()]);
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(b).toEqual(a);
    expect(await configure()).toEqual(a);
    expect((await op("command.status", { requestId })).data).toMatchObject({
      outcome: "confirmed",
      result: a.data,
    });
  });
  it("checks stored rows before tightening a shape and validates every writer", async () => {
    const { host, cardId, emails } = await board("row-shape", { collections: { tasks: {} } });
    const path = "/_kitshn/data/tasks";
    const active = {
      collections: {
        tasks: {
          shape: { fields: { title: { type: "string" }, done: { type: "boolean", optional: true } } },
        },
      },
      inbound: { task: { auth: "wire", target: { kind: "collection", collection: "tasks" } } },
    };
    const configure = () => op("site.configure", { cardId, active });
    expect((await write(host, path + "?id=old", emails.ana, "POST", { title: 42 })).status).toBe(201);
    expect((await configure()).error?.message).toContain("data.title");
    expect((await write(host, path + "/old", emails.ana, "PATCH", { title: "one" })).status).toBe(200);
    const changed = await configure();
    expect(changed.ok, JSON.stringify(changed)).toBe(true);
    expect((await write(host, path, emails.ana, "POST", {})).status).toBe(400);
    expect((await write(host, path + "/old", emails.ana, "PATCH", { done: true })).status).toBe(200);
    expect((await write(host, path + "/old", emails.ana, "PATCH", { title: null })).status).toBe(400);
    expect((await write(host, "/_kitshn/in/task", emails.ana, "POST", { title: false })).status).toBe(400);
    const invalid = await op("site.rows_mutate", {
      cardId,
      collection: "tasks",
      action: "create",
      data: { title: "x", privatekey: "privatevalue" },
    });
    expect(invalid.error?.code).toBe("invalid");
    expect(JSON.stringify(invalid)).not.toMatch(/privatekey|privatevalue/);
    const row = (await json(await visit(host, path + "/old", emails.ana))).body;
    const restore = await op("site.import", {
      cardId,
      snapshot: { version: 1, rows: [{ ...row, data: { title: 1 } }] },
    });
    expect(restore.error?.message).toContain("data.title");
    expect((await json(await visit(host, path + "/old", emails.ana))).body).toEqual(row);
  });
  it("installs and removes indexes when the approved configuration changes", async () => {
    const { cardId, host, emails } = await board("index-config", { collections: { tasks: {} } });
    const site = v3Env.SITE_DO!.getByName(cardId);
    const installed = () =>
      runInDurableObject(
        site,
        (_, state) =>
          state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB 'site_compound_*'").toArray()
            .length,
      );
    const configure = (compoundIndexes: unknown[]) =>
      op("site.configure", { cardId, active: { collections: { tasks: { compoundIndexes } } } });
    expect(await installed()).toBe(0);
    const index = { where: ["status", "priority"], sort: "createdAt" };
    expect((await configure([index])).ok).toBe(true);
    expect(await installed()).toBe(1);
    expect((await configure([{ ...index, where: ["bad.field"] }])).ok).toBe(false);
    expect(await installed()).toBe(1);
    const data = { status: "ready", priority: 1 };
    expect((await write(host, "/_kitshn/data/tasks", emails.ana, "POST", data)).ok).toBe(true);
    const path = "/_kitshn/data/tasks?where=" + encodeURIComponent(JSON.stringify(data));
    expect(await (await visit(host, path, emails.ana)).json()).toMatchObject({ rows: [{ data }] });
    expect((await configure([])).ok).toBe(true);
    expect(await installed()).toBe(0);
  });
  it("takes no settings that are older than what it has", async () => {
    const site = v3Env.SITE_DO!.getByName("settings-order");
    const send = (at: number, name: string) =>
      site.syncSettings("settings-order", { at, indexes: [], crons: [{ name, schedule: "0 3 * * *" }] });
    const names = async () => (await site.crons()).map((cron) => cron.name);
    expect([await send(2, "new"), await send(1, "old"), await names()]).toEqual([true, false, ["new"]]);
    expect([await send(3, "newer"), await names()]).toEqual([true, ["newer"]]);
  });
  it("recovers edits across newer writes, deletion and recreation without exposing them to a peer", async () => {
    const { host, emails } = await board("edit-recovery", { collections: { tasks: {} } });
    const path = "/_kitshn/data/tasks";
    const add = async () =>
      (await (await write(host, path + "?id=a", emails.ana, "POST", { n: 0 })).json()) as {
        revision: string;
      };
    const current = async () =>
      (await (await visit(host, path + "/a", emails.ana)).json()) as { revision: string; version: number };
    await add();
    for (const action of ["patch", "delete"] as const) {
      const handle = (await (
        await write(host, "/_kitshn/recovery/prepare", emails.ana, "POST", { action, name: "tasks" })
      ).json()) as { id: string };
      const status = async (who: Who) =>
        (await write(host, "/_kitshn/recovery/check", who, "POST", handle)).json();
      const { revision } = await current();
      const submit = (rev: string | null) =>
        write(
          host,
          "/_kitshn/recovery/edit/tasks/a",
          emails.ana,
          action === "patch" ? "PATCH" : "DELETE",
          action === "patch" ? { n: 1 } : undefined,
          { "x-kitshn-request-id": handle.id, ...(rev ? { "if-match": rev } : {}) },
        );
      expect((await submit(null)).status).toBe(400);
      expect((await submit("r" + "0".repeat(32))).status).toBe(409);
      expect(await status(emails.ana)).toEqual({ status: "unknown" });
      expect((await submit(revision)).ok).toBe(true);
      if (action === "delete") await add();
      else expect((await write(host, path + "/a", emails.ana, "PATCH", { n: 2 })).ok).toBe(true);
      const next = await current();
      const proof = { status: "committed", id: "a" };
      expect(await status(emails.ana)).toEqual(proof);
      expect(await status(emails.bob)).toEqual({ status: "unknown" });
      expect(await (await submit(revision)).json()).toEqual(proof);
      expect((await submit(next.revision)).status).toBe(400);
      expect(await current()).toEqual(next);
    }
  });
  it("recovers a lost create reply for the issuing leaf after deletion and refuses changed intent", async () => {
    const { host, emails } = await board("recover-row", {
      collections: { tasks: { createRateLimit: { max: 1, windowSec: 60 } }, other: {} },
    });
    const post = (path: string, who: Who, body: unknown, headers: Record<string, string> = {}) =>
      write(host, "/_kitshn/" + path, who, "POST", body, headers);
    const collection = "tasks";
    const { id } = (await (await post("recovery/init", emails.ana, { collection })).json()) as { id: string };
    const header = { "x-kitshn-request-id": id };
    const submit = (title: string) => post("recovery/create/tasks", emails.ana, { title }, header);
    const status = async (who: Who) => (await post("recovery/status", who, { collection, id })).json();
    expect(await status(emails.ana)).toEqual({ status: "unknown" });
    const expired = await post("recovery/create/tasks", null, { title: "first" }, header);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ login: "/_kitshn/login" });
    const answers = await Promise.all([submit("first"), submit("first")]);
    expect(answers.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 201]);
    const proof = (await status(emails.ana)) as { id: string };
    expect(proof).toEqual({ status: "committed", id: expect.any(String) });
    for (const response of answers) expect(await response.json()).toEqual(proof);
    expect(await status(emails.anaPhone)).toEqual({ status: "unknown" });
    expect(await status(emails.bob)).toEqual({ status: "unknown" });
    expect((await submit("changed")).status).toBe(400);
    expect((await post("recovery/create/other", emails.ana, {}, header)).status).toBe(400);
    const next = (await (await post("recovery/init", emails.ana, { collection })).json()) as { id: string };
    expect(
      (await post("recovery/create/tasks", emails.ana, {}, { "x-kitshn-request-id": next.id })).status,
    ).toBe(429);
    expect((await post("data/tasks", emails.ana, {})).status).toBe(429);
    expect((await write(host, "/_kitshn/data/tasks/" + proof.id, emails.ana, "DELETE")).status).toBe(204);
    expect(await (await submit("first")).json()).toEqual(proof);
    expect((await visit(host, "/_kitshn/data/tasks/" + proof.id, emails.ana)).status).toBe(404);
  });
  it("bounds preparation and status independently of each other and create", async () => {
    const { host, cardId, emails } = await board("recovery-limits", { collections: { tasks: {} } });
    const send = (route: string, id?: string) =>
      write(host, "/_kitshn/recovery/" + route, emails.ana, "POST", { collection: "tasks", id });
    const { id } = (await (await send("init")).json()) as { id: string };
    // One of the 30 is above.
    expect(await upToLimit(cardId, 29, () => send("init"))).toEqual([200, 200, 429]);
    expect(await upToLimit(cardId, 30, () => send("status", id))).toEqual([200, 200, 429]);
    expect(
      (
        await write(
          host,
          "/_kitshn/recovery/create/tasks",
          emails.ana,
          "POST",
          {},
          { "x-kitshn-request-id": id },
        )
      ).status,
    ).toBe(201);
  });
  it("requires the same anonymous browser context and current create authority", async () => {
    const { host, cardId } = await board("recover-public", {
      collections: {
        inbox: { createRateLimit: { max: 1, windowSec: 60 }, rules: { create: "view", read: "none" } },
      },
    });
    const send = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      write(host, "/_kitshn/" + path, null, "POST", body, headers);
    const collection = "inbox";
    expect(await (await visit(host, "/_kitshn/me", null)).json()).toMatchObject({
      recovery: { actions: ["row.create", "patch", "delete"] },
    });
    expect((await send("recovery/init", { collection: "missing" })).status).toBe(404);
    expect((await send("recovery/status", { collection })).status).toBe(400);
    const init = await send("recovery/init", { collection });
    const cookie = init.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    const { id } = (await init.json()) as { id: string };
    const header = { "x-kitshn-request-id": id };
    expect((await send("recovery/create/inbox", {}, header)).status).toBe(400);
    const context = { cookie: cookie.split(";")[0]! };
    const out = await visit(host, "/_kitshn/logout", null, { headers: context });
    expect(out.headers.get("set-cookie")).toMatch(/__Host-kitshn-recovery=;[^,]*Max-Age=0/);
    expect((await send("recovery/create/inbox", {}, { ...header, ...context })).status).toBe(201);
    await setPause("pause");
    try {
      expect((await send("recovery/init", { collection })).status).toBe(503);
      expect(await (await send("recovery/status", { collection, id }, context)).json()).toMatchObject({
        status: "committed",
      });
    } finally {
      await setPause("off");
    }
    expect(await (await send("recovery/status", { collection, id })).json()).toEqual({ status: "unknown" });
    expect(await (await send("recovery/status", { collection, id }, context)).json()).toMatchObject({
      status: "committed",
    });
    expect(
      (
        await op("site.configure", {
          cardId,
          active: { collections: { inbox: { rules: { create: "none" } } } },
        })
      ).ok,
    ).toBe(true);
    expect((await send("recovery/status", { collection, id }, context)).status).toBe(401);
  });
  it("limits creation per visitor and collection, while edits and other collections stay available", async () => {
    const requests = {
      rules: { create: "view" },
      createRateLimit: { max: 1, windowSec: 90 },
      maxCreateBodyBytes: 2,
    } as const;
    const { host, emails } = await board("rows-limit", {
      collections: { requests, other: requests, free: { createRateLimit: false, maxCreateBodyBytes: 10 } },
    });
    const path = "/_kitshn/data/requests";
    expect((await write(host, path + "?id=first", emails.ana, "POST", {})).status).toBe(201);
    const limited = await write(host, path, emails.anaPhone, "POST", {});
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "90"]);
    const guest = (n: number) => write(host, path, null, "POST", {}, { "cf-connecting-ip": `192.0.2.${n}` });
    for (let i = 1; i < HOOK_TOTAL_FACTOR; i++) expect((await guest(i)).status).toBe(201);
    expect((await guest(HOOK_TOTAL_FACTOR)).status).toBe(429);
    expect(rows((await json(await visit(host, path, null))).body)).toHaveLength(HOOK_TOTAL_FACTOR);
    expect((await write(host, path + "/first", emails.ana, "PATCH", { title: "edited" })).status).toBe(200);
    expect((await write(host, path + "/first", emails.ana, "DELETE")).status).toBe(204);
    expect((await write(host, "/_kitshn/data/other", emails.ana, "POST", {})).status).toBe(201);
    const submit = (x: string) => write(host, "/_kitshn/data/free", emails.ana, "POST", { x });
    expect((await submit("€")).status).toBe(413);
    expect((await submit("é")).status).toBe(201);
    expect((await submit("é")).status).toBe(201);
  });

  it("creates, lists, patches and deletes rows under its rules, with ETag and If-Match", async () => {
    const { host, emails, identity, leaves } = await board("rows", {
      collections: { notes: { indexes: ["tag", "priority"] } },
    });
    const created = await write(host, "/_kitshn/data/notes", emails.ana, "POST", { text: "hi", tag: "a" });
    expect(created.status).toBe(201);
    expect(created.headers.get("etag")).toBe('"v1"');
    const note = (await created.json()) as Record<string, unknown>;
    expect(note).toMatchObject({ collection: "notes", data: { text: "hi", tag: "a" }, version: 1 });
    expect(note["createdBy"]).toBe(identity);
    const path = `/_kitshn/data/notes/${String(note["id"])}`;

    // Anyone views the site, so anyone reads; only use writes, and a write needs CSRF and no Pause.
    expect((await json(await visit(host, path, null))).body).toMatchObject({ id: note["id"] });
    expect(await errorCode(await write(host, "/_kitshn/data/notes", null, "POST", { x: 1 }))).toEqual([
      401,
      "sign-in",
    ]);
    const noCsrf = await visit(host, "/_kitshn/data/notes", emails.ana, { method: "POST", body: "{}" });
    expect(noCsrf.status).toBe(403);
    expect((await visit(host, "/_kitshn/data/nope", null)).status).toBe(404);
    expect((await visit(host, "/_kitshn/data/constructor", null)).status).toBe(404);
    expect(await errorCode(await write(host, "/_kitshn/data/notes", emails.ana, "POST", [1]))).toEqual([
      400,
      "invalid",
    ]);

    // author | control: Bob may not touch Ana's row, her other login may, and so may control.
    expect(await errorCode(await write(host, path, emails.bob, "PATCH", { text: "bob" }))).toEqual([
      403,
      "refused",
    ]);
    expect(await errorCode(await write(host, path, null, "DELETE"))).toEqual([401, "sign-in"]);
    const patched = await write(
      host,
      path,
      emails.anaPhone,
      "PATCH",
      { text: null, done: true },
      { "if-match": '"v1"' },
    );
    expect((await json(patched)).body).toMatchObject({ version: 2, data: { tag: "a", done: true } });
    const stale = await json(
      await write(host, path, emails.ana, "PATCH", { done: false }, { "if-match": '"v1"' }),
    );
    expect(stale).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" }, current: { version: 2 } },
    });
    await setPause("pause");
    try {
      expect((await write(host, path, emails.ana, "DELETE")).status).toBe(503);
      expect((await visit(host, path, null)).status).toBe(200);
    } finally {
      await setPause("off");
    }
    expect((await write(host, path, OWNER, "DELETE")).status).toBe(204);
    expect((await visit(host, path, null)).status).toBe(404);
    // Only a controller learns that a row is missing; Ana is refused as for a row of someone else.
    expect((await write(host, path, OWNER, "DELETE")).status).toBe(404);
    expect(await errorCode(await write(host, path, emails.ana, "DELETE"))).toEqual([403, "refused"]);

    // A chosen id is taken once.
    expect((await write(host, "/_kitshn/data/notes?id=fixed", emails.bob, "POST", { n: 1 })).status).toBe(
      201,
    );
    expect(
      await errorCode(await write(host, "/_kitshn/data/notes?id=fixed", emails.bob, "POST", { n: 2 })),
    ).toEqual([409, "exists"]);
    expect((await json(await visit(host, "/_kitshn/data/notes/fixed", null))).body["createdBy"]).toBe(
      leaves.bob,
    );
  });

  it("filters, sorts and pages in SQL", async () => {
    const { host, emails } = await board("rows-list", { collections: { items: { indexes: ["tag"] } } });
    for (const [tag, priority] of [
      ["a", 3],
      ["b", 1],
      ["a", 1],
      ["a", 2],
    ] as const)
      expect((await write(host, "/_kitshn/data/items", emails.ana, "POST", { tag, priority })).status).toBe(
        201,
      );
    const list = async (query: string) =>
      (await json(await visit(host, `/_kitshn/data/items?${query}`, null))).body;
    const where = encodeURIComponent(JSON.stringify({ tag: "a" }));
    const first = await list(`where=${where}&sort=data.priority&dir=asc&limit=2`);
    expect(rows(first).map((row) => (row["data"] as { priority: number }).priority)).toEqual([1, 2]);
    expect(first["cursor"]).toEqual(expect.any(String));
    expect(first).not.toHaveProperty("total");
    expect(await list("includeTotal=false")).not.toHaveProperty("total");
    const second = await list(
      `where=${where}&sort=data.priority&dir=asc&limit=2&cursor=${String(first["cursor"])}&includeTotal=true`,
    );
    expect(rows(second).map((row) => (row["data"] as { priority: number }).priority)).toEqual([3]);
    expect(second["cursor"]).toBeNull();
    expect(second["total"]).toBe(3);
    for (const invalid of ["1", "", "true&includeTotal=false"])
      expect((await visit(host, "/_kitshn/data/items?includeTotal=" + invalid, null)).status).toBe(400);
    expect(rows(await list("")).length).toBe(4);
    for (const bad of ["sort=data.a-b", "limit=0", "limit=201", "dir=up", "where=[1]", "cursor=nope"])
      expect((await visit(host, `/_kitshn/data/items?${bad}`, null)).status, bad).toBe(400);
  });

  it("keeps an agent's total scoped to all matching rows while paging past intervening changes", async () => {
    const { cardId, host, emails } = await board("page-total", {
      collections: { items: { rules: { read: "author" } } },
    });
    const list = (cursor?: string) =>
      op("site.rows_list", {
        cardId,
        collection: "items",
        where: { done: false },
        sort: "data.rank",
        dir: "asc",
        limit: 2,
        includeTotal: true,
        ...(cursor ? { cursor } : {}),
      });
    const add = (rank: number, done = false) =>
      op("site.rows_mutate", {
        cardId,
        collection: "items",
        action: "create",
        id: "row" + rank,
        data: { rank, done },
      });
    for (const rank of [1, 2, 3, 4]) expect((await add(rank)).ok).toBe(true);
    await add(5, true);
    expect(
      (await write(host, "/_kitshn/data/items", emails.ana, "POST", { rank: 0, done: false })).status,
    ).toBe(201);
    const first = await list();
    expect(first.data).toMatchObject({ total: 4, rows: [{ id: "row1" }, { id: "row2" }] });
    const cursor = String(first.data!["cursor"]);
    await add(0);
    expect((await list(cursor)).data).toMatchObject({
      total: 5,
      rows: [{ id: "row3" }, { id: "row4" }],
      cursor: null,
    });
    for (const id of ["row1", "row3", "row4"])
      expect((await op("site.rows_mutate", { cardId, collection: "items", action: "delete", id })).ok).toBe(
        true,
      );
    expect((await list(cursor)).data).toEqual({ total: 2, rows: [], cursor: null });
    expect(
      (await op("site.rows_mutate", { cardId, collection: "items", action: "delete", id: "row2" })).ok,
    ).toBe(true);
    expect((await list(cursor)).error?.message).toMatch(/restart/i);
    expect((await list(btoa("o:2"))).error?.message).toMatch(/restart/i);
  });

  it("keeps author rows to their author, in lists, reads and live events", async () => {
    const { host, emails } = await board("rows-author", {
      live: true,
      collections: {
        diary: { rules: { read: "author", update: "author" } },
        board: {},
        staff: { rules: { read: "control" } },
      },
    });
    const ana = await openLive(host, emails.ana);
    const bob = await openLive(host, emails.bob);
    const anonymous = await openLive(host, null);
    const entry = (await json(await write(host, "/_kitshn/data/diary", emails.ana, "POST", { mood: "ok" })))
      .body;
    await write(host, "/_kitshn/data/staff", OWNER, "POST", { secret: true });
    await write(host, "/_kitshn/data/board", emails.bob, "POST", { hello: 1 });
    const rowEvents = (messages: Array<Record<string, unknown>>) => messages.filter((m) => m.type === "row");
    for (const socket of [ana, bob, anonymous])
      await until(() => rowEvents(socket.messages).some((m) => m.collection === "board"), "the board event");
    expect(rowEvents(ana.messages).map((m) => m.collection)).toEqual(["diary", "board"]);
    for (const other of [bob, anonymous])
      expect(rowEvents(other.messages).map((m) => m.collection)).toEqual(["board"]);
    expect(rowEvents(ana.messages)[0]).toMatchObject({
      action: "create",
      id: entry["id"],
      row: { data: { mood: "ok" } },
    });

    expect(rows((await json(await visit(host, "/_kitshn/data/diary", emails.anaPhone))).body).length).toBe(1);
    expect(rows((await json(await visit(host, "/_kitshn/data/diary", emails.bob))).body)).toEqual([]);
    for (const [who, total] of [
      [emails.anaPhone, 1],
      [emails.bob, 0],
    ] as const)
      expect(
        (await json(await visit(host, "/_kitshn/data/diary?includeTotal=true", who))).body,
      ).toMatchObject({ total });
    expect((await visit(host, "/_kitshn/data/diary", null)).status).toBe(401);
    expect((await visit(host, `/_kitshn/data/diary/${String(entry["id"])}`, emails.bob)).status).toBe(403);
    // A missing row answers Bob the same as a row of Ana, so he never learns which ids exist.
    expect((await visit(host, "/_kitshn/data/diary/missing", emails.bob)).status).toBe(403);
    expect((await write(host, "/_kitshn/data/diary/missing", emails.bob, "PATCH", { mood: 1 })).status).toBe(
      403,
    );
    expect((await visit(host, "/_kitshn/data/staff", emails.ana)).status).toBe(403);
    expect(rows((await json(await visit(host, "/_kitshn/data/staff", OWNER))).body).length).toBe(1);
    for (const socket of [ana, bob, anonymous]) socket.socket.close(1000, "done");
  });
});

describe("an Active Site query", () => {
  const queries = {
    mine: {
      sql: "SELECT id, json_extract(data_json, '$.text') AS text FROM rows WHERE collection = 'notes' AND created_by = :me ORDER BY id",
    },
    bytag: {
      sql: "SELECT COUNT(*) AS n FROM rows WHERE json_extract(data_json, '$.tag') = :tag",
      params: ["tag"],
    },
    staff: { level: "control", sql: "SELECT 1 AS one" },
  } as const;

  it("runs declared read-only SQL with :me and declared parameters only", async () => {
    const { host, cardId, emails } = await board("query", { collections: { notes: {} }, queries });
    for (const [who, id, text] of [
      [emails.ana, "a1", "one"],
      [emails.anaPhone, "a2", "two"],
      [emails.bob, "b1", "three"],
    ] as const)
      await write(host, `/_kitshn/data/notes?id=${id}`, who, "POST", {
        text,
        tag: who === emails.bob ? "x" : "y",
      });
    expect((await json(await visit(host, "/_kitshn/query/mine", emails.ana))).body).toEqual({
      rows: [
        { id: "a1", text: "one" },
        { id: "a2", text: "two" },
      ],
      truncated: false,
    });
    expect(rows((await json(await visit(host, "/_kitshn/query/mine", null))).body)).toEqual([]);
    expect(rows((await json(await visit(host, "/_kitshn/query/bytag?tag=y", null))).body)).toEqual([
      { n: 2 },
    ]);
    expect((await visit(host, "/_kitshn/query/bytag?me=x", null)).status).toBe(400);
    expect((await visit(host, "/_kitshn/query/bytag?other=1", null)).status).toBe(400);
    const posted = await write(host, "/_kitshn/query/bytag", null, "POST", { params: { tag: "x" } });
    expect(rows((await json(posted)).body)).toEqual([{ n: 1 }]);
    expect((await visit(host, "/_kitshn/query/bytag", null, { method: "POST", body: "{}" })).status).toBe(
      403,
    );
    expect(await errorCode(await visit(host, "/_kitshn/query/staff", emails.ana))).toEqual([403, "refused"]);
    expect((await visit(host, "/_kitshn/query/staff", OWNER)).status).toBe(200);

    // Unsafe SQL never gets into a config, and the object checks it again at run time.
    for (const sql of ["DELETE FROM rows", "SELECT * FROM hook_deliveries", "SELECT 1; DROP TABLE rows"])
      expect((await op("site.configure", { cardId, active: { queries: { bad: { sql } } } })).ok, sql).toBe(
        false,
      );
    const site = siteObject(cardId);
    expect(await site.runQuery("DELETE FROM rows", {})).toMatchObject({ problem: expect.any(String) });
    expect(await site.runQuery("SELECT * FROM sqlite_master", {})).toMatchObject({
      problem: expect.any(String),
    });
    expect(rows((await json(await visit(host, "/_kitshn/data/notes", null))).body).length).toBe(3);
  });

  it("reads each statement to its end, so that an index can still go", async () => {
    const { cardId } = await board("query-ends", { collections: { notes: {} } });
    const site = v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
    await runInDurableObject(site, (object, { storage: { sql } }) => {
      const { data } = object as unknown as { readonly data: SiteData };
      /** One statement that stopped half way locks all tables: "database table is locked". */
      const nothingIsOpen = () => {
        sql.exec("CREATE INDEX probe ON rows (id)");
        sql.exec("DROP INDEX probe");
      };
      const count = 1 + Math.ceil(MAX_PAGE_BYTES / MAX_VALUE_BYTES);
      const caller = { level: "control", principalId: "owner" } as const;
      for (let i = 0; i < count; i++)
        expect(
          data.writeRow({
            collection: "notes",
            indexes: [],
            guard: { caller, read: "view", allow: "use" },
            ifMatch: null,
            change: { kind: "create", id: `n${i}`, data: { text: "x".repeat(MAX_VALUE_BYTES - 100) } },
          }),
        ).toMatchObject({ ok: true });
      const page = data.listRows({
        collection: "notes",
        principalId: "owner",
        scope: "all",
        where: [],
        sort: { by: { field: "text" }, dir: "asc" },
        limit: count,
        cursor: null,
        indexes: [],
      }) as RowPage;
      expect(page.cursor).not.toBeNull();
      expect(page.rows.length).toBeLessThan(count);
      nothingIsOpen();

      expect(data.checkShapes({ notes: { fields: { text: { type: "number" } } } } as never)).toContain(
        "does not match",
      );
      nothingIsOpen();
    });
  });

  it("gives each column the name that SQLite gives it in the query as it stands", async () => {
    const { cardId } = await board("query-names", { collections: { notes: {} } });
    const site = v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
    await runInDurableObject(site, (_, { storage: { sql } }) => {
      for (const id of ["n1", "n2"])
        sql.exec(
          "INSERT INTO rows (collection, id, data_json, created_at, updated_at) VALUES ('notes', ?, '{}', 1, 1)",
          id,
        );
    });
    // Apps read these keys, so nothing may stand around their query.
    const two = "FROM rows x JOIN rows y ON y.id='n2' WHERE x.id='n1'";
    const answers: Record<string, object[]> = {
      "SELECT ID FROM rows ORDER BY id": [{ id: "n1" }, { id: "n2" }],
      "SELECT Id AS Key, r.ID FROM rows r WHERE id='n1'": [{ Key: "n1", id: "n1" }],
      "WITH c(x) AS (SELECT 1) SELECT X FROM c": [{ x: 1 }],
      "SELECT 1 AS a, 2 AS A": [{ a: 1, A: 2 }],
      // Of two with the same name, the last one counts.
      "SELECT 1 AS a, 2 AS a, 3 AS b, 4 AS a": [{ a: 4, b: 3 }],
      [`SELECT x.id, y.id ${two}`]: [{ id: "n2" }],
      // Out of an inner query, SQLite tells them apart.
      "SELECT * FROM (SELECT 1 AS a, 2 AS a)": [{ a: 1, "a:1": 2 }],
      [`SELECT * FROM (SELECT x.id, y.id ${two})`]: [{ id: "n1", "id:1": "n2" }],
      "SELECT 1 AS a, 2 AS 'a:1', count(*), max(version)+1 FROM rows": [
        { a: 1, "a:1": 2, "count(*)": 2, "max(version)+1": 2 },
      ],
      "SELECT 1 AS n UNION ALL VALUES (2)": [{ n: 1 }, { n: 2 }],
      "SELECT id FROM rows ORDER BY id DESC LIMIT 1 OFFSET 1": [{ id: "n1" }],
      "SELECT id FROM rows ORDER BY id DESC LIMIT 1, 1": [{ id: "n1" }],
      "SELECT id FROM rows ORDER BY id LIMIT -1": [{ id: "n1" }, { id: "n2" }],
    };
    for (const [text, rows] of Object.entries(answers))
      expect(await site.runQuery(text, {}), text).toEqual({ rows, truncated: false });
  });

  it("gives control site.sql with a row cap, and refuses it to others", async () => {
    const { cardId } = await board("query-agent", { collections: { notes: {} } });
    await op("site.rows_mutate", { cardId, collection: "notes", action: "create", data: { n: 1 } });
    expect(
      await op("site.sql", { cardId, sql: "SELECT COUNT(*) AS n FROM rows WHERE created_by = :me" }),
    ).toMatchObject({ ok: true, data: { rows: [{ n: 1 }], truncated: false } });
    const many = await op("site.sql", {
      cardId,
      sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 600) SELECT x FROM c",
    });
    expect(many.ok).toBe(true);
    expect(many.data!["rows"] as unknown[]).toHaveLength(500);
    expect(many.data?.["truncated"]).toBe(true);
    expect((await op("site.sql", { cardId, sql: "SELECT * FROM hook_deliveries" })).error?.code).toBe(
      "invalid",
    );
    expect((await op("site.sql", { cardId, sql: "UPDATE rows SET version = 9" })).error?.code).toBe(
      "invalid",
    );
  });
});

/** An upload from a page of the site. */
const send = (host: string, who: Who, bytes: Uint8Array, headers: Record<string, string> = {}) =>
  visit(host, "/_kitshn/uploads", who, {
    method: "POST",
    headers: {
      origin: `https://${host}`,
      "x-kitshn-requested": "1",
      "content-length": String(bytes.byteLength),
      ...headers,
    },
    body: bytes,
  });

const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("Active Site uploads", () => {
  it("recovers one file, protects nested row references and never revives a cleaned upload", async () => {
    const { host, cardId, emails } = await board("upload-retry", {
      uploads: { enabled: true },
      collections: { photos: {} },
    });
    const handle = (await (
      await write(host, "/_kitshn/recovery/prepare", emails.ana, "POST", { action: "upload", name: "" })
    ).json()) as { id: string };
    const status = async (who: Who) =>
      (await write(host, "/_kitshn/recovery/check", who, "POST", handle)).json();
    const upload = (text: string) =>
      visit(host, "/_kitshn/recovery/upload", emails.ana, {
        method: "POST",
        headers: {
          origin: "https://" + host,
          "x-kitshn-requested": "1",
          "x-kitshn-request-id": handle.id,
          "content-length": String(text.length),
        },
        body: bytesOf(text),
      });
    const [one, two] = await Promise.all([upload("abc"), upload("abc")]);
    const file = (await one.json()) as { id: string; url: string };
    expect(file.id).toBeTruthy();
    expect(await two.json()).toEqual(file);
    expect(await status(emails.bob)).toEqual({ status: "unknown" });
    expect(await status(emails.ana)).toEqual({ status: "committed", attachment: "unattached", upload: file });
    expect(await (await upload("abc")).json()).toEqual(file);
    expect((await upload("def")).status).toBe(409);
    expect((await op("site.uploads_stats", { cardId })).data).toEqual({ count: 1, totalBytes: 3 });
    const cleanup = (who: Who) => write(host, "/_kitshn/recovery/cleanup/" + file.id, who, "DELETE");
    expect((await cleanup(emails.bob)).status).toBe(403);
    const path = "/_kitshn/data/photos";
    expect((await write(host, path + "?id=a", emails.ana, "POST", { files: [{ url: file.url }] })).ok).toBe(
      true,
    );
    expect(await status(emails.ana)).toMatchObject({ attachment: "attached" });
    expect((await cleanup(emails.ana)).status).toBe(409);
    expect((await write(host, file.url, emails.ana, "DELETE")).status).toBe(409);
    expect(await (await visit(host, file.url, emails.ana)).text()).toBe("abc");
    expect((await write(host, path + "/a", emails.ana, "DELETE")).ok).toBe(true);
    expect((await cleanup(emails.ana)).status).toBe(204);
    expect(await status(emails.ana)).toEqual({ status: "removed", id: file.id });
    expect((await upload("abc")).status).toBe(409);
    expect((await visit(host, file.url, emails.ana)).status).toBe(404);
  });
  it("streams files to R2 and serves them sandboxed, under the upload rules", async () => {
    const { host, cardId, emails, identity } = await board("uploads", {
      uploads: { enabled: true, maxBytes: 64 },
    });
    const sent = await send(host, emails.ana, bytesOf("PNGDATA"), {
      "content-type": "image/png",
      "x-kitshn-filename": encodeURIComponent("../my cat.png"),
    });
    expect(sent.status).toBe(201);
    const upload = (await sent.json()) as Record<string, unknown>;
    expect(upload).toMatchObject({
      filename: "my cat.png",
      contentType: "image/png",
      sizeBytes: 7,
      createdBy: identity,
      url: `/_kitshn/uploads/${String(upload["id"])}`,
    });
    const key = `files/${cardId}/_uploads/${String(upload["id"])}/my_cat.png`;
    expect(await v3Env.BUCKET!.head(key)).not.toBeNull();

    const served = await visit(host, String(upload["url"]), null);
    expect(served.status).toBe(200);
    expect(new TextDecoder().decode(await served.arrayBuffer())).toBe("PNGDATA");
    expect(served.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("cache-control")).toBe("private, max-age=3600");
    // No static path reaches an upload, so its rules and headers always apply.
    expect((await visit(host, `/_uploads/${String(upload["id"])}/my_cat.png`, null)).status).toBe(404);

    const page = (await (
      await send(host, emails.bob, bytesOf("<script>1</script>"), { "content-type": "text/html" })
    ).json()) as Record<string, unknown>;
    const html = await visit(host, String(page["url"]), null);
    expect(html.headers.get("content-disposition")).toMatch(/^attachment;/);
    await html.body?.cancel();

    // Guards: sign-in, CSRF, the cap with and without a declared length, and Pause.
    expect(await errorCode(await send(host, null, bytesOf("x")))).toEqual([401, "sign-in"]);
    expect((await send(host, emails.ana, bytesOf("x"), { "x-kitshn-requested": "0" })).status).toBe(403);
    expect(await errorCode(await send(host, emails.ana, new Uint8Array(65)))).toEqual([413, "too-large"]);
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(100));
        controller.close();
      },
    });
    const noLength = await visit(host, "/_kitshn/uploads", emails.ana, {
      method: "POST",
      headers: { origin: `https://${host}`, "x-kitshn-requested": "1" },
      body: chunked,
    });
    expect(noLength.status).toBe(411);
    const empty = await send(host, emails.ana, bytesOf(""));
    expect(await json(empty)).toEqual({
      status: 400,
      body: { error: { code: "invalid", message: "This file is empty." } },
    });
    await setPause("pause");
    try {
      expect((await send(host, emails.ana, bytesOf("x"))).status).toBe(503);
      expect((await visit(host, String(upload["url"]), null)).status).toBe(200);
    } finally {
      await setPause("off");
    }

    expect(await op("site.uploads_stats", { cardId })).toMatchObject({
      ok: true,
      data: { count: 2, totalBytes: 7 + "<script>1</script>".length },
    });

    // author | control: Bob may not delete Ana's file; Ana may.
    const del = (who: Who) =>
      visit(host, String(upload["url"]), who, {
        method: "DELETE",
        headers: { origin: `https://${host}`, "x-kitshn-requested": "1" },
      });
    expect((await del(emails.bob)).status).toBe(403);
    expect((await del(emails.anaPhone)).status).toBe(204);
    expect(await v3Env.BUCKET!.head(key)).toBeNull();
    // Gone: Bob is refused as before, so a delete never tells him whether the file existed.
    expect((await del(emails.bob)).status).toBe(403);
    expect((await visit(host, String(upload["url"]), null)).status).toBe(404);
    expect((await visit(host, "/_kitshn/uploads/nope", null)).status).toBe(404);
  });

  it("serves byte ranges of an upload from R2, so a browser can seek a video", async () => {
    const { host, emails } = await board("uploads-range", { uploads: { enabled: true } });
    const upload = (await (
      await send(host, emails.ana, bytesOf("0123456789"), { "content-type": "video/mp4" })
    ).json()) as Record<string, unknown>;
    const get = (range: string | null, method = "GET") =>
      visit(host, String(upload["url"]), null, { method, headers: range === null ? {} : { range } });
    const textOf = async (answer: Response) => new TextDecoder().decode(await answer.arrayBuffer());

    const whole = await get(null);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(await textOf(whole)).toBe("0123456789");
    for (const [range, body, contentRange] of [
      ["bytes=0-1", "01", "bytes 0-1/10"],
      ["bytes=7-", "789", "bytes 7-9/10"],
      ["bytes=-4", "6789", "bytes 6-9/10"],
      ["bytes=8-99", "89", "bytes 8-9/10"],
    ]) {
      const part = await get(range!);
      expect(part.status, range).toBe(206);
      expect(part.headers.get("content-range"), range).toBe(contentRange);
      expect(part.headers.get("content-length"), range).toBe(String(body!.length));
      expect(part.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(await textOf(part), range).toBe(body);
    }
    const past = await get("bytes=10-");
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */10");
    const multi = await get("bytes=0-1,4-5");
    expect(multi.status).toBe(200);
    expect(await textOf(multi)).toBe("0123456789");

    const head = await get(null, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("10");
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(head.headers.get("content-type")).toBe("video/mp4");
    expect(await textOf(head)).toBe("");
    expect((await get("bytes=0-1", "HEAD")).headers.get("content-range")).toBe("bytes 0-1/10");
  });

  it("serves the files of a private upload rule to its level only, never from a shared cache", async () => {
    const { host, emails } = await board("uploads-private", { uploads: { enabled: true, read: "use" } });
    const upload = (await (await send(host, emails.bob, bytesOf("x"))).json()) as Record<string, unknown>;
    expect((await visit(host, String(upload["url"]), null)).status).toBe(401);
    const served = await visit(host, String(upload["url"]), emails.ana);
    expect(served.headers.get("cache-control")).toBe("no-store");
    await served.body?.cancel();
  });
});

describe("Active Site data lifecycle", () => {
  it("refuses Undo after the irreversible purge claim, including a partial failure and retry", async () => {
    const { cardId } = await board("purge-claim", { state: true });
    const changeId = await made("card.delete", { cardId }, "changeId");
    const now = Date.now() + 8 * DAY_MS;
    expect(
      await runInDurableObject(kernel(), (_, state) => claimSitePurge(state.storage.sql, cardId, now)),
    ).toBe(true);
    const undo = () => op("change.undo", { changeId });
    expect(await undo()).toMatchObject({ ok: false, error: { message: expect.stringContaining("purge") } });
    const purge = (at: number) => runInDurableObject(kernel(), (instance) => instance.purgeDeletedSites(at));
    expect(await purge(now)).toEqual([]);
    expect(await purge(now + 60_000)).toEqual([cardId]);
    expect(await undo()).toMatchObject({ ok: false, error: { message: expect.stringContaining("purge") } });
  });
  it("keeps all data through card.delete and change.undo, and purges it only after 7 days", async () => {
    const { host, cardId, emails } = await board("keep", {
      state: true,
      collections: { notes: {} },
      uploads: { enabled: true },
    });
    await write(host, "/_kitshn/state", emails.ana, "PUT", { phase: 2 });
    await write(host, "/_kitshn/data/notes?id=n1", emails.ana, "POST", { text: "keep me" });
    const upload = (await (await send(host, emails.ana, bytesOf("file"))).json()) as Record<string, unknown>;
    const key = `files/${cardId}/_uploads/${String(upload["id"])}/file`;
    const purge = (now: number) =>
      runInDurableObject(kernel(), (instance) => instance.purgeDeletedSites(now));

    const deleted = await made("card.delete", { cardId }, "changeId");
    expect((await visit(host, "/_kitshn/state", null)).status).not.toBe(200);
    expect(await purge(Date.now() + DAY_MS)).toEqual([]);
    await made("change.undo", { changeId: deleted }, "changeId");
    expect((await json(await visit(host, "/_kitshn/state", null))).body).toMatchObject({
      value: { phase: 2 },
    });
    expect((await json(await visit(host, "/_kitshn/data/notes/n1", null))).body).toMatchObject({
      data: { text: "keep me" },
    });
    const kept = await visit(host, String(upload["url"]), null);
    expect(new TextDecoder().decode(await kept.arrayBuffer())).toBe("file");
    // The Undo took the marker away, so no purge ever comes for this card.
    expect(await purge(Date.now() + 30 * DAY_MS)).toEqual([]);
    expect((await visit(host, "/_kitshn/data/notes/n1", null)).status).toBe(200);

    await made("card.delete", { cardId }, "changeId");
    expect(await purge(Date.now() + 6 * DAY_MS)).toEqual([]);
    expect(await v3Env.BUCKET!.head(key)).not.toBeNull();
    expect(await purge(Date.now() + 7 * DAY_MS + 60_000)).toEqual([cardId]);
    expect(await v3Env.BUCKET!.head(key)).toBeNull();
    expect(await siteObject(cardId).exportSite()).toEqual({
      version: 1,
      kv: [],
      rows: [],
      uploads: [],
    });
    expect(await purge(Date.now() + 30 * DAY_MS)).toEqual([]);
  });

  it("exports and imports kv and rows, and lets agents list and change rows under the rules", async () => {
    const { host, cardId, emails } = await board("export", {
      state: true,
      kv: true,
      collections: { notes: { rules: { read: "author | control" } }, open: {} },
    });
    await write(host, "/_kitshn/state", emails.ana, "PUT", { a: 1 });
    await write(host, "/_kitshn/data/notes?id=ana", emails.ana, "POST", { by: "ana" });
    const created = await op("site.rows_mutate", {
      cardId,
      collection: "notes",
      action: "create",
      id: "agent",
      data: { by: "agent" },
    });
    expect(created).toMatchObject({ ok: true, data: { row: { id: "agent", version: 1 } } });
    const patched = await op("site.rows_mutate", {
      cardId,
      collection: "notes",
      action: "patch",
      id: "agent",
      patch: { more: true },
      ifVersion: 1,
    });
    expect(patched).toMatchObject({
      ok: true,
      data: { row: { version: 2, data: { by: "agent", more: true } } },
    });
    const stale = await op("site.rows_mutate", {
      cardId,
      collection: "notes",
      action: "delete",
      id: "agent",
      ifVersion: 1,
    });
    expect(stale.error?.code).toBe("invalid");
    const listed = await op("site.rows_list", { cardId, collection: "notes", sort: "createdAt", dir: "asc" });
    expect((listed.data!["rows"] as Array<{ id: string }>).map((row) => row.id)).toEqual(["ana", "agent"]);
    // A visitor with no login lists an open collection, but not one whose read rule needs an author.
    const publicList = (collection: string) =>
      worker.fetch(
        new Request("https://kit.example.com/public/op/site.rows_list", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId, collection }),
        }),
        v3Env,
      );
    expect(((await (await publicList("open")).json()) as OpBody).ok).toBe(true);
    expect(((await (await publicList("notes")).json()) as OpBody).ok).toBe(false);

    const exported = await op("site.export", { cardId });
    expect(exported.ok).toBe(true);
    const snapshot = exported.data as { kv: unknown[]; rows: Array<{ id: string }>; uploads: unknown[] };
    expect(snapshot).toMatchObject({ version: 1, uploads: [] });
    expect(snapshot.kv).toEqual([
      expect.objectContaining({ scope: "shared", key: "state", value: { a: 1 } }),
    ]);
    expect(snapshot.rows.map((row) => row.id).sort()).toEqual(["agent", "ana"]);

    await op("site.rows_mutate", { cardId, collection: "notes", action: "delete", id: "agent" });
    await op("site.kv_set", { cardId, key: "state", value: { a: 2 } });
    const imported = await op("site.import", {
      cardId,
      snapshot: { version: 1, kv: snapshot.kv, rows: snapshot.rows },
    });
    expect(imported).toMatchObject({ ok: true, data: { kv: 1, rows: 2 } });
    expect((await op("site.export", { cardId })).data).toEqual(exported.data);
    expect((await json(await visit(host, "/_kitshn/state", null))).body).toMatchObject({ value: { a: 1 } });
    const bad = await op("site.import", {
      cardId,
      snapshot: { version: 1, rows: [{ ...snapshot.rows[0], id: "a/b" }] },
    });
    expect(bad.error?.code).toBe("invalid");
  });

  it("hardens SQL quote bypasses, hides SQLite errors from visitors, preserves uploads on static wipe, and enforces upload byte quota", async () => {
    const { host, cardId, emails } = await board("hardened", {
      queries: {
        badjson: { sql: "SELECT json_extract(:p, '$.a') AS x", params: ["p"] },
        proto: { sql: "SELECT :constructor AS c", params: ["constructor"] },
      },
      uploads: { enabled: true, maxBytes: 100, maxTotalBytes: 12 },
    });
    // I1: double-quoted single quote cannot hide DELETE.
    const bypass = await op("site.sql", {
      cardId,
      sql: `WITH t("'") AS (SELECT 1) DELETE FROM rows WHERE id NOT IN (SELECT "'" FROM t) RETURNING id`,
    });
    expect(bypass.ok).toBe(false);
    // Minor 5: inherited Object.prototype properties never bind as query params.
    const protoRes = await json(await visit(host, "/_kitshn/query/proto", null));
    expect(protoRes).toMatchObject({ status: 200, body: { rows: [{ c: null }] } });
    // Minor 1: non-control caller does not see SQLite error detail; control does.
    const anonErr = await json(await visit(host, "/_kitshn/query/badjson?p=%7Bbad", null));
    expect(anonErr.status).toBe(500);
    expect(String((anonErr.body["error"] as { message: string }).message)).toBe("The query badjson failed.");
    const ownerErr = await json(await visit(host, "/_kitshn/query/badjson?p=%7Bbad", OWNER));
    expect(ownerErr.status).toBe(500);
    expect(String((ownerErr.body["error"] as { message: string }).message)).toContain("SQLITE_ERROR");

    // I2 & I3: static files.delete (path: null) keeps _uploads/, and maxTotalBytes rejects over-quota uploads.
    await v3Env.BUCKET!.put(`files/${cardId}/index.html`, "<h1>hi</h1>");
    const up1 = await json(
      await send(host, emails.ana, bytesOf("12345678"), {
        "content-type": "text/plain",
        "x-kitshn-filename": "a.txt",
      }),
    );
    expect(up1.status).toBe(201);
    const upOverQuota = await send(host, emails.ana, bytesOf("abcdefgh"), {
      "content-type": "text/plain",
      "x-kitshn-filename": "b.txt",
    });
    expect(upOverQuota.status).toBe(413);
    // Wipe static site files: index.html goes, _uploads/ stays intact.
    expect((await op("files.delete", { cardId, path: null })).ok).toBe(true);
    expect(await v3Env.BUCKET!.head(`files/${cardId}/index.html`)).toBeNull();
    expect((await visit(host, String(up1.body["url"]), null)).status).toBe(200);
    expect((await op("site.uploads_stats", { cardId })).data).toEqual({ count: 1, totalBytes: 8 });
  });
});

// ── Slice 5: op buttons, inbound webhooks, notify, crons and the client module ──

/** A second Active Site that op buttons act on, with a shared state document. */
async function opTarget(name: string) {
  const cardId = await made(
    "card.create",
    {
      name: "site",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: `${name}.example.com` } },
    },
    "cardId",
  );
  await made("site.configure", { cardId, active: { kv: true } }, "changeId");
  return cardId;
}

const press = (
  host: string,
  button: string,
  who: Who,
  input: unknown = {},
  extra: Record<string, string> = {},
) => write(host, `/_kitshn/op/${button}`, who, "POST", input, extra);

const targetKey = async (cardId: string, key: string) =>
  (await op("site.kv_get", { cardId, key })).data?.["value"] ?? null;

/** Changes one field of the `active` config in place, as a stale or forged config would hold it. */
const editActive = (
  cardId: string,
  change: (active: Record<string, Record<string, Record<string, unknown>>>) => void,
) =>
  runInDurableObject(kernel(), (_, state) => {
    const card = getCard(state.storage.sql, cardId)!;
    const active = structuredClone(card.capabilities.data!.config) as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    change(active);
    putCard(state.storage.sql, {
      ...card,
      capabilities: {
        ...card.capabilities,
        data: { ...card.capabilities.data!, config: active as JsonObject },
      },
    });
  });

describe("an Active Site op button", () => {
  it("runs one op on its card as the caller, with fixed input that the browser cannot change", async () => {
    const target = await opTarget("op-target");
    const { host, cardId, emails, identity, leaves } = await board("op-run", {
      ops: {
        status: {
          cardId: target,
          op: "site.kv_set",
          fixedInput: { key: "status" },
          allowInputKeys: ["value"],
        },
        admin: { cardId: target, op: "site.kv_set", fixedInput: { key: "admin" }, level: "control" },
      } as never,
    });
    await wire(target, identity, "use");
    const ran = await json(
      await press(host, "status", emails.ana, {
        value: "green",
        key: "other",
        cardId: "groceries",
        extra: 1,
      }),
    );
    expect(ran).toMatchObject({ status: 200, body: { status: "ok", data: { value: "green", version: 1 } } });
    // The op ran as Ana: the entry records her principal, not the owner who configured the button.
    expect((ran.body["data"] as Record<string, unknown>)["updatedBy"]).toBe(identity);
    expect(await targetKey(target, "status")).toBe("green");
    expect((await op("site.kv_get", { cardId: target, key: "other" })).data?.["version"]).toBe(0);
    // Bob uses the board but holds no Wire on the target: the configurer's access does not lend him one.
    expect(await errorCode(await press(host, "status", emails.bob, { value: "red" }))).toEqual([
      403,
      "refused",
    ]);
    expect(await targetKey(target, "status")).toBe("green");
    // Guards: unknown button, method, CSRF, sign-in, level and Pause.
    expect((await press(host, "missing", emails.ana)).status).toBe(404);
    expect((await press(host, "constructor", emails.ana)).status).toBe(404);
    expect((await write(host, "/_kitshn/op/status", emails.ana, "GET")).status).toBe(405);
    const noCsrf = await visit(host, "/_kitshn/op/status", emails.ana, { method: "POST", body: "{}" });
    expect(noCsrf.status).toBe(403);
    expect(await errorCode(await press(host, "status", null))).toEqual([401, "sign-in"]);
    expect(await errorCode(await press(host, "admin", emails.ana))).toEqual([403, "refused"]);
    expect((await press(host, "status", emails.ana, [1])).status).toBe(400);
    await setPause("pause");
    try {
      expect(await errorCode(await press(host, "status", emails.ana))).toEqual([503, "paused"]);
    } finally {
      await setPause("off");
    }
    // A configurer who no longer holds the call stops the button, even for a caller who does.
    await editActive(cardId, (active) => {
      active["ops"]!["status"]!["grantedBy"] = leaves.carol;
    });
    expect(await errorCode(await press(host, "status", emails.ana, { value: "x" }))).toEqual([
      403,
      "refused",
    ]);
  });

  it("refuses a login that no Member stands behind", async () => {
    const target = await opTarget("op-visitor");
    const button = {
      cardId: target,
      op: "site.kv_set",
      fixedInput: { key: "status" },
      allowInputKeys: ["value"],
    };
    const { host, cardId } = await board("op-visitor-board", { ops: { status: button } } as never);
    await wire(cardId, KERNEL_SETS.signedIn.id, "use");
    // Even a target that everyone uses runs no op for a login that names no Member.
    await wire(target, "everyone", "use");
    expect(await errorCode(await press(host, "status", "eve@elsewhere.example", { value: "x" }))).toEqual([
      403,
      "refused",
    ]);
    expect(await targetKey(target, "status")).toBeNull();
  });

  it("refuses privilege-granting and config ops (wire.set, site.configure, card.delete) on op buttons", async () => {
    const target = await opTarget("op-scope");
    const { host, cardId } = await board("op-scope-board", {
      ops: {
        status: {
          cardId: target,
          op: "site.kv_set",
          fixedInput: { key: "status" },
          allowInputKeys: ["value"],
        },
      },
    } as never);
    for (const forbidden of ["wire.set", "site.configure", "card.delete", "member.create"]) {
      const configured = await op("site.configure", {
        cardId,
        active: { ops: { bad: { cardId: target, op: forbidden } } },
      });
      expect(configured.ok, forbidden).toBe(false);
    }
    // Defense in depth: even tampering the stored card body with a forbidden op cannot run it.
    await editActive(cardId, (active) => {
      active["ops"]!["status"]!["op"] = "wire.set";
    });
    const answer = await press(host, "status", "owner@example.com");
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.ok).toBe(false);
  });

  it("answers an Ask with its Approval page, and shows its state only to the caller", async () => {
    const target = await opTarget("op-ask");
    const { host, emails, crew } = await board("op-ask-board", {
      ops: {
        status: {
          cardId: target,
          op: "site.kv_set",
          fixedInput: { key: "status" },
          allowInputKeys: ["value"],
        },
      },
    } as never);
    expect(
      (
        await op("wire.set", {
          wireId: null,
          targetKind: "card",
          targetId: target,
          who: crew,
          level: "use",
          ops: null,
          needsPasskey: false,
          asks: "owner",
          endsAt: null,
        })
      ).ok,
    ).toBe(true);
    const prepare = async () =>
      (await (
        await write(host, "/_kitshn/recovery/prepare", emails.bob, "POST", { action: "op", name: "status" })
      ).json()) as { id: string };
    let handle = await prepare();
    const submit = (value = "amber") =>
      write(
        host,
        "/_kitshn/recovery/op/status",
        emails.bob,
        "POST",
        { value },
        { "x-kitshn-request-id": handle.id },
      );
    const check = async (who: Who) =>
      (await write(host, "/_kitshn/recovery/check", who, "POST", handle)).json();
    const pending = await (await submit()).json();
    expect(pending).toMatchObject({ status: "pending", url: expect.any(String) });
    const { status: waits, url } = pending as { status: string; url: string };
    expect(await check(emails.bob)).toMatchObject({ status: waits, url });
    expect(await check(emails.ana)).toEqual({ status: "unknown" });
    expect(await (await submit()).json()).toMatchObject({ status: waits, url });
    expect((await submit("blue")).status).toBe(409);
    const asked = await json(await press(host, "status", emails.bob, { value: "amber" }));
    expect(asked).toMatchObject({ status: 202, body: { status: "ask" } });
    const askId = String(asked.body["askId"]);
    expect(asked.body["url"]).toBe(`https://kit.example.com/ask/${encodeURIComponent(askId)}`);
    expect(await targetKey(target, "status")).toBeNull();
    const status = (who: Who) => visit(host, `/_kitshn/ask/${askId}`, who);
    expect(await json(await status(emails.bob))).toEqual({ status: 200, body: { status: "pending" } });
    expect((await status(emails.ana)).status).toBe(404);
    expect((await status(null)).status).toBe(401);
    expect((await visit(host, "/_kitshn/ask/no-such-ask", emails.bob)).status).toBe(404);
    expect(
      (
        await op("ask.answer", {
          askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        })
      ).ok,
    ).toBe(true);
    expect(await json(await status(emails.bob))).toEqual({ status: 200, body: { status: "approved" } });
    // The approval presses it. A page that presses again changes nothing.
    await Promise.all([submit(), submit()]);
    const finished = { status: "completed", approved: true, askId };
    await vi.waitFor(async () => expect(await check(emails.bob)).toEqual(finished));
    expect(await (await submit()).json()).toEqual(finished);
    expect((await op("site.kv_get", { cardId: target, key: "status" })).data).toMatchObject({ version: 1 });
    expect(await targetKey(target, "status")).toBe("amber");
    for (const decision of ["denied", "expired"]) {
      handle = await prepare();
      const { askId } = (await (await submit("blue")).json()) as { askId: string };
      if (decision === "denied") expect((await op("ask.answer", { askId, answer: "deny" })).ok).toBe(true);
      else
        await runInDurableObject(kernel(), (_, state) => {
          state.storage.sql.exec(
            "UPDATE request_parents SET expires_at=1, frozen=json_set(frozen,'$.expiresAt',1) WHERE id=?",
            askId,
          );
        });
      const expected = { askId, status: decision };
      expect(await check(emails.bob)).toEqual(expected);
      expect(await (await submit("blue")).json()).toEqual(expected);
      expect(await targetKey(target, "status")).toBe("amber");
    }
    // Two presses of the same button wait for one request. The first one goes on exactly once.
    handle = await prepare();
    const grant = (await (await submit("green")).json()) as { askId: string };
    const original = handle;
    handle = await prepare();
    expect(await (await submit("green")).json()).toEqual(grant);
    const duplicate = handle;
    handle = original;
    expect(
      (
        await op("ask.answer", {
          askId: grant.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        })
      ).ok,
    ).toBe(true);
    await Promise.all([submit("green"), submit("green")]);
    await vi.waitFor(async () =>
      expect(await check(emails.bob)).toEqual({ status: "completed", approved: true, askId: grant.askId }),
    );
    handle = duplicate;
    expect(await (await submit("green")).json()).toEqual({ status: "unknown" });
    expect((await op("site.kv_get", { cardId: target, key: "status" })).data).toMatchObject({ version: 2 });
  });

  it("shows checking only while the kernel runs the claim, and never runs a press twice", async () => {
    const target = await opTarget("op-claim");
    const { host, emails, identity } = await board("op-claim-board", {
      ops: {
        status: {
          cardId: target,
          op: "site.kv_set",
          fixedInput: { key: "status" },
          allowInputKeys: ["value"],
        },
      },
    } as never);
    await wire(target, identity, "use");
    const prepare = async () =>
      (await (
        await write(host, "/_kitshn/recovery/prepare", emails.ana, "POST", { action: "op", name: "status" })
      ).json()) as { id: string };
    const submit = (handle: { id: string }) =>
      write(
        host,
        "/_kitshn/recovery/op/status",
        emails.ana,
        "POST",
        { value: "green" },
        { "x-kitshn-request-id": handle.id },
      );
    const check = async (handle: { id: string }) =>
      (await write(host, "/_kitshn/recovery/check", emails.ana, "POST", handle)).json();
    // Replaces the next kernel op call only. A held call waits inside the kernel until `resume`.
    type Held = { op: (...args: unknown[]) => Promise<unknown>; entered?: boolean; resume?: () => void };
    const nextOp = (hold: boolean) =>
      runInDurableObject(kernel(), (instance) => {
        const kernelOp = instance as unknown as Held;
        const original = kernelOp.op.bind(instance);
        const held = new Promise<void>((resolve) => (kernelOp.resume = resolve));
        kernelOp.op = async (...args) => {
          delete (kernelOp as Partial<Held>).op;
          if (!hold) throw new Error("crash");
          kernelOp.entered = true;
          await held;
          return original(...args);
        };
      });
    const inKernel = <T>(read: (held: Held) => T) =>
      runInDurableObject(kernel(), (instance) => read(instance as unknown as Held));

    let handle = await prepare();
    await nextOp(true);
    const first = submit(handle);
    await until(() => inKernel((held) => held.entered));
    expect(await check(handle)).toEqual({ status: "checking" });
    expect(await (await submit(handle)).json()).toEqual({ status: "checking" });
    await inKernel((held) => held.resume!());
    expect(await (await first).json()).toEqual({ status: "completed" });
    expect((await op("site.kv_get", { cardId: target, key: "status" })).data).toMatchObject({ version: 1 });

    // An unhandled failure releases the claim. The press reads unknown and never runs again.
    handle = await prepare();
    await nextOp(false);
    await expect(submit(handle)).rejects.toThrow("crash");
    expect(await check(handle)).toEqual({ status: "unknown" });
    expect(await (await submit(handle)).json()).toEqual({ status: "unknown" });
    expect((await op("site.kv_get", { cardId: target, key: "status" })).data).toMatchObject({ version: 1 });
  });

  it("reopens an interrupted button claim and follows its Job without dispatching twice", async () => {
    await dev("/");
    await runInDurableObject(kernel(), (_, state) => {
      const sql = state.storage.sql;
      const live = new Set<string>();
      const open = (inFlight = live) =>
        new SiteAction(
          sql,
          inFlight,
          "attempt",
          "owner" as import("@kitshn/core").MemberId,
          "board",
          "restart",
          null,
        );
      expect(open().claim()).toBeNull();
      expect(open().claim()).toBe(false);
      expect(open().progress()).toEqual({ status: "checking" });
      // A restarted kernel holds none of the claims of the previous one.
      expect(open(new Set()).progress()).toEqual({ status: "unknown" });
      // A claim that outlives its policy decision lost its press.
      sql.exec(
        "UPDATE command_receipts SET result=json_set(result,'$.claimedAt',?) WHERE op='site.button'",
        Date.now() - CLAIM_STALE_MS - 1,
      );
      expect(open().progress()).toEqual({ status: "unknown" });
      expect(open().claim()).toBe(false);
      open().started();
      const job = {
        id: "job",
        placeId: null,
        cardId: null,
        kind: "restart",
        caller: "owner",
        progress: null,
        summary: null,
        createdAt: Date.now(),
      } as const;
      putJob(sql, { ...job, state: "running" });
      open().trackJob(job.id);
      for (const [state, status] of [
        ["queued", "unknown"],
        ["running", "started"],
        ["lost", "unknown"],
        ["failed", "failed"],
        ["succeeded", "completed"],
      ] as const) {
        putJob(sql, { ...job, state });
        expect(open().progress()).toEqual({ status });
        expect(open().claim()).toBe(false);
      }
    });
  });

  it("applies and removes compound indexes on committed configuration changes", async () => {
    const { cardId } = await board("index-changes", { collections: { notes: {} } });
    const installed = () =>
      runInDurableObject(v3Env.SITE_DO!.getByName(cardId), (_, state) =>
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'site_compound_*'")
          .toArray(),
      );
    const configure = (where: string[]) =>
      op("site.configure", {
        cardId,
        active: { collections: { notes: { compoundIndexes: [{ where, sort: "createdAt" }] } } },
      });
    expect(await installed()).toHaveLength(0);
    expect((await configure(["status", "priority"])).ok).toBe(true);
    const original = await installed();
    expect(original).toHaveLength(1);
    expect((await configure(["duplicate", "duplicate"])).ok).toBe(false);
    expect(await installed()).toEqual(original);
    expect((await configure(["priority"])).ok).toBe(true);
    expect(await installed()).not.toEqual(original);
    expect(await installed()).toHaveLength(1);
    await made("site.configure", { cardId, active: { collections: { notes: {} } } }, "changeId");
    expect(await installed()).toHaveLength(0);
  });

  it("checks op button configs: the card exists and the configurer uses it", async () => {
    const { cardId } = await board("op-config", null);
    const configure = (ops: unknown) => op("site.configure", { cardId, active: { ops } });
    expect((await configure({ x: { cardId: "no-such-card", op: "site.kv_set" } })).error?.code).toBe(
      "not-found",
    );
    expect(
      (await configure({ x: { cardId, op: "site.kv_set", fixedInput: { cardId: "other" } } })).error?.code,
    ).toBe("invalid");
    const target = await opTarget("op-config-target");
    expect((await configure({ x: { cardId: target, op: "site.kv_set", grantedBy: "carol" } })).ok).toBe(true);
    const stored = await runInDurableObject(
      kernel(),
      (_, state) => getCard(state.storage.sql, cardId)!.capabilities.data!.config,
    );
    expect((stored as { ops: { x: { grantedBy: string } } }).ops.x.grantedBy).toBe("owner");
  });
});

/** An inbound call from a server: JSON, no Origin, no CSRF header. */
const inbound = (host: string, name: string, body: unknown, headers: Record<string, string> = {}) =>
  worker.fetch(
    new Request(`https://${host}/_kitshn/in/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    v3Env,
  );

describe("the depth of a value", () => {
  /** Without `JSON.stringify`, which stops at some depth itself. */
  const text = (levels: number) => `{"m":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}}`;
  it("is at most 100 levels on each way into a Site", async () => {
    const { host, cardId, emails } = await board("depth", {
      state: true,
      kv: true,
      collections: { notes: { rules: { create: "view" } } },
      inbound: {
        row: { auth: "wire", target: { kind: "collection", collection: "notes" } },
        key: { auth: "wire", target: { kind: "kv", key: "said" } },
      },
    } as never);
    const send = (path: string, method: string, body: string) =>
      visit(host, "/_kitshn/" + path, emails.ana, {
        method,
        body,
        headers: { origin: `https://${host}`, "x-kitshn-requested": "1", "content-type": "application/json" },
      });
    const refused = { error: { code: "invalid", message: "A value nests at most 100 levels." } };
    for (const [path, method] of [
      ["data/notes", "POST"],
      ["kv/one", "PUT"],
      ["kv/me/one", "PUT"],
      ["state", "PUT"],
      ["in/row", "POST"],
      ["in/key", "POST"],
    ] as const) {
      expect((await send(path, method, text(100))).ok, path).toBe(true);
      for (const levels of [101, 5000, 100_000])
        expect(await json(await send(path, method, text(levels))), path).toEqual({
          status: 400,
          body: refused,
        });
    }
    // Objects of a patch have their smaller limit, and all of it has this one.
    expect((await send("state", "PATCH", text(5000))).status).toBe(400);
    const list = await json(
      await visit(host, "/_kitshn/data/notes?where=" + encodeURIComponent('{"m":1}'), emails.ana),
    );
    expect(list).toMatchObject({ status: 200, body: { rows: [] } });

    const value = JSON.parse(text(101)) as unknown;
    const problem = { ok: false, error: { code: "invalid", message: "A value nests at most 100 levels." } };
    expect(await op("site.kv_set", { cardId, key: "one", value })).toMatchObject(problem);
    expect(
      await op("site.rows_mutate", { cardId, collection: "notes", action: "create", data: value }),
    ).toMatchObject(problem);
    const entry = { scope: "shared", key: "one", value, version: 1, updatedAt: 1, updatedBy: null };
    expect(await op("site.import", { cardId, snapshot: { version: 1, kv: [entry] } })).toMatchObject({
      ok: false,
      error: { message: "kv one: A value nests at most 100 levels." },
    });
    // A whole call has room for a value at its limit, and not for more.
    expect(await op("site.kv_set", { cardId, key: "one", value: JSON.parse(text(100)) })).toMatchObject({
      ok: true,
    });
    expect(await op("site.kv_set", { cardId, key: "one", value: JSON.parse(text(1000)) })).toMatchObject({
      ok: false,
      error: { message: "The body is not JSON, or it nests deeper than 128 levels." },
    });
  });
});

describe("an Active Site inbound webhook", () => {
  it("takes a bearer secret from its store, writes a row with no author, and broadcasts it live", async () => {
    const vaultId = await vault({ GH_SECRET: "s3cret-token" });
    const { host, cardId, leaves } = await board("in-secret", {
      live: true,
      collections: { events: {} },
      inbound: {
        gh: {
          auth: { secretStore: { storeId: vaultId, key: "GH_SECRET" } },
          target: { kind: "collection", collection: "events" },
        },
      },
    } as never);
    const { socket, messages } = await openLive(host, null);
    const created = await json(
      await inbound(host, "gh", { action: "opened" }, { authorization: "Bearer s3cret-token" }),
    );
    expect(created).toMatchObject({
      status: 201,
      body: { collection: "events", data: { action: "opened" }, createdBy: null },
    });
    await until(() => messages.some((m) => m["type"] === "row" && m["action"] === "create"), "row event");
    expect((await inbound(host, "gh", { n: 2 }, { "x-kitshn-secret": "s3cret-token" })).status).toBe(201);
    for (const headers of [
      {},
      { authorization: "Bearer wrong" },
      { authorization: "Basic s3cret-token" },
      { "x-kitshn-secret": "s3cret-tokenx" },
    ])
      expect(await errorCode(await inbound(host, "gh", {}, headers)), JSON.stringify(headers)).toEqual([
        401,
        "secret",
      ]);
    expect((await inbound(host, "gh", [1], { authorization: "Bearer s3cret-token" })).status).toBe(400);
    expect((await inbound(host, "missing", {}, { authorization: "Bearer s3cret-token" })).status).toBe(404);
    // A browser on another site, or a form, cannot reach it.
    expect(
      (
        await inbound(
          host,
          "gh",
          {},
          { authorization: "Bearer s3cret-token", origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await inbound(
          host,
          "gh",
          {},
          { authorization: "Bearer s3cret-token", "sec-fetch-site": "cross-site" },
        )
      ).status,
    ).toBe(403);
    expect(
      (await inbound(host, "gh", {}, { authorization: "Bearer s3cret-token", "content-type": "text/plain" }))
        .status,
    ).toBe(415);
    await setPause("pause");
    try {
      expect((await inbound(host, "gh", {}, { authorization: "Bearer s3cret-token" })).status).toBe(503);
    } finally {
      await setPause("off");
    }
    // The grant is now a Member who does not use the store (Carol): the secret no longer opens it.
    await editActive(cardId, (active) => {
      active["inbound"]!["gh"]!["grantedBy"] = leaves.carol;
    });
    expect(await errorCode(await inbound(host, "gh", {}, { authorization: "Bearer s3cret-token" }))).toEqual([
      401,
      "secret",
    ]);
    const rows = (await op("site.rows_list", { cardId, collection: "events" })).data?.["rows"] as unknown[];
    expect(rows).toHaveLength(2);
    socket.close();
  });

  it("takes a kitshn login with use (a person or a service token) and writes a kv key live", async () => {
    const { host, cardId, emails, identity } = await board("in-wire", {
      live: true,
      kv: true,
      inbound: {
        last: { auth: "wire", target: { kind: "kv", key: "last" } },
        merge: {
          auth: "wire",
          target: { kind: "kv", key: "merged", mode: "patch" },
          rateLimit: { max: 2, windowSec: 60 },
        },
      },
    } as never);
    const { socket, messages } = await openLive(host, null);
    const cookie = async (email: string) => ({
      cookie: `__Host-kitshn-login-token=${await accessToken(await hostAud(host), { email })}`,
    });
    expect(await json(await inbound(host, "last", { sha: "abc" }, await cookie(emails.ana)))).toMatchObject({
      status: 200,
      body: { value: { sha: "abc" }, version: 1, updatedBy: identity },
    });
    await until(() => messages.some((m) => m["type"] === "kv" && m["key"] === "last"), "kv event");
    expect((await inbound(host, "last", {}, await cookie(emails.carol))).status).toBe(403);
    expect((await inbound(host, "last", {})).status).toBe(401);
    // A token leaf with a Wire on the site calls with its Access service token.
    const token = await made(
      "member.set",
      { memberId: null, name: "ci", kind: "leaf", verifier: "token", externalId: "ci.access" },
      "memberId",
    );
    const asToken = async () => ({
      "cf-access-jwt-assertion": await accessToken(await hostAud(host), { common_name: "ci.access" }),
    });
    expect((await inbound(host, "last", { by: "ci" }, await asToken())).status).toBe(403);
    await wire(cardId, token, "use");
    expect(await json(await inbound(host, "last", { by: "ci" }, await asToken()))).toMatchObject({
      status: 200,
      body: { value: { by: "ci" }, updatedBy: token },
    });
    // A service token never signs in to any other route of the site.
    const me = await json(await visit(host, "/_kitshn/me", null, { headers: await asToken() }));
    expect(me.body["signedIn"]).toBe(false);
    // patch merges, and the rate limit counts per sender.
    expect((await inbound(host, "merge", { a: 1 }, await asToken())).status).toBe(200);
    expect(await json(await inbound(host, "merge", { b: 2 }, await asToken()))).toMatchObject({
      body: { value: { a: 1, b: 2 } },
    });
    expect((await inbound(host, "merge", { c: 3 }, await asToken())).status).toBe(429);
    socket.close();
  });

  it("checks inbound configs: stores, collections and kv", async () => {
    const vaultId = await vault({ K: "v" });
    const { cardId } = await board("in-config", null);
    const configure = (active: unknown) => op("site.configure", { cardId, active });
    expect(
      (
        await configure({
          inbound: { a: { auth: "wire", target: { kind: "collection", collection: "none" } } },
        })
      ).error?.code,
    ).toBe("invalid");
    expect(
      (await configure({ inbound: { a: { auth: "wire", target: { kind: "kv", key: "k" } } } })).error?.code,
    ).toBe("invalid");
    expect(
      (
        await configure({
          inbound: {
            a: {
              auth: { secretStore: { storeId: "no-such-card", key: "K" } },
              target: { kind: "kv", key: "k" },
            },
          },
          kv: true,
        })
      ).error?.code,
    ).toBe("not-found");
    expect(
      (
        await configure({
          inbound: {
            a: { auth: { secretStore: { storeId: vaultId, key: "K" } }, target: { kind: "kv", key: "k" } },
          },
          kv: true,
        })
      ).ok,
    ).toBe(true);
  });
});

/** A browser push subscription with a real P-256 key, so the Worker can encrypt to it. */
async function pushDevice(endpoint: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  return {
    id: endpoint.slice(-8),
    endpoint,
    keys: { p256dh: b64(raw), auth: b64(crypto.getRandomValues(new Uint8Array(16))) },
    label: null,
    createdAt: 0,
  };
}

describe("an Active Site notify", () => {
  it("pushes only to its configured recipients, under the level, CSRF, Pause, path and rate limit", async () => {
    await dev("/api/push");
    const { host, emails, leaves, cardId } = await board("notify", {
      notify: { enabled: true, recipients: [] as string[], rateLimit: { max: 3, windowSec: 60 } },
    });
    await op("site.configure", {
      cardId,
      active: { notify: { enabled: true, recipients: [leaves.ana], rateLimit: { max: 3, windowSec: 60 } } },
    });
    const devices = {
      ana: await pushDevice("https://push.example.org/ana-device"),
      carol: await pushDevice("https://push.example.org/carol-device"),
    };
    await runInDurableObject(kernel(), (_, state) => {
      writeDevices(state.storage.sql, leaves.ana, [devices.ana]);
      writeDevices(state.storage.sql, leaves.carol, [devices.carol]);
    });
    const seen = targets(() => new Response(null, { status: 201 }));
    const send = (who: Who, body: unknown, extra: Record<string, string> = {}) =>
      write(host, "/_kitshn/notify", who, "POST", body, extra);
    expect(
      await json(await send(emails.bob, { title: "Build done", body: "All green", path: "/runs/1" })),
    ).toEqual({
      status: 200,
      body: { sent: 1 },
    });
    expect(seen.map((request) => request.url)).toEqual(["https://push.example.org/ana-device"]);
    expect(seen[0]?.headers.get("content-encoding")).toBe("aes128gcm");
    expect((await send(emails.bob, { title: "x", path: "https://evil.example/" })).status).toBe(400);
    expect((await send(emails.bob, { title: "x", recipients: [leaves.carol] })).status).toBe(400);
    expect((await send(null, { title: "x" })).status).toBe(401);
    expect((await send(emails.carol, { title: "x" })).status).toBe(403);
    const noCsrf = await visit(host, "/_kitshn/notify", emails.bob, {
      method: "POST",
      body: '{"title":"x"}',
    });
    expect(noCsrf.status).toBe(403);
    await setPause("pause");
    try {
      expect((await send(emails.bob, { title: "x" })).status).toBe(503);
    } finally {
      await setPause("off");
    }
    // The rate limit counts each call that passed the level: the one sent and the two refused bodies.
    expect((await send(emails.bob, { title: "again" })).status).toBe(429);
    expect(seen.every((request) => request.url === "https://push.example.org/ana-device")).toBe(true);
    expect((await visit(host, "/_kitshn/notify", emails.bob, { method: "GET" })).status).toBe(405);
  });

  it("refuses unknown recipients and is off unless enabled", async () => {
    const { host, cardId, emails } = await board("notify-config", { state: true });
    expect(
      (await op("site.configure", { cardId, active: { notify: { enabled: true, recipients: ["nobody"] } } }))
        .error?.code,
    ).toBe("not-found");
    expect((await write(host, "/_kitshn/notify", emails.ana, "POST", { title: "x" })).status).toBe(404);
  });
});

describe("Active Site crons", () => {
  it("fire their hook at the due time on the one alarm, skip during a Pause, and share the alarm with retries", async () => {
    await appCard("app-cron");
    await hookToken("app-cron");
    let up = true;
    // The SiteDO sends these, so their bodies are read where they were made.
    const bodies: unknown[] = [];
    const seen = targets(async (request) => {
      bodies.push(await request.json());
      return up ? new Response("ok") : new Response("down", { status: 503 });
    });
    // The alarms run on the real clock. Half an hour ahead, no minute that starts during the test fires a cron by itself.
    const minute = (new Date().getUTCMinutes() + 30) % 60;
    const hourly = `${minute} * * * *`;
    const { cardId } = await board("cron", {
      hooks: {
        tick: toApp("app-cron"),
        queued: toApp("app-cron", { delivery: "queue" }),
      },
      crons: {
        every: { schedule: hourly, hook: "tick", payload: { n: 1 } },
        nightly: { schedule: `${minute} 3 * * *`, hook: "queued" },
      },
    } as never);
    const site = v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
    const crons = () =>
      runInDurableObject(site, async (instance: SiteDO) =>
        (await instance.crons()).map((cron) => ({ ...cron, nextRunAt: Number(cron.nextRunAt) })),
      );
    const alarm = () => runInDurableObject(site, (_: SiteDO, state) => state.storage.getAlarm());
    const deliveries = async () =>
      ((await op("site.deliveries", { cardId })).data?.["deliveries"] ?? []) as Array<
        Record<string, unknown>
      >;
    const due = (name: string, at = 0) =>
      runInDurableObject(site, (_: SiteDO, state) =>
        state.storage.sql.exec("UPDATE cron_state SET next_run_at = ? WHERE name = ?", at, name),
      );
    const listed = await crons();
    expect(listed.map((cron) => cron.name)).toEqual(["every", "nightly"]);
    const every = listed[0]!;
    expect(every.nextRunAt).toBeGreaterThan(Date.now());
    expect(every.nextRunAt).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    expect(every.nextRunAt % 60_000).toBe(0);
    expect(await alarm()).toBe(every.nextRunAt);

    await due("every");
    await runAlarm(site);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://app-cron.example.com/api/hooks/in");
    expect(seen[0]?.headers.get("cf-access-client-id")).toBe(tokenOf("app-cron").clientId);
    expect(bodies[0]).toMatchObject({
      actor: { principalId: null, kind: "cron" },
      cardId,
      hook: "tick",
      payload: { cron: "every", scheduledAt: new Date(0).toISOString(), payload: { n: 1 } },
    });
    const after = (await crons())[0]!;
    expect(after.nextRunAt).toBeGreaterThan(Date.now());
    expect(after.lastRunAt).not.toBeNull();

    // A Pause skips the run and moves on; waking up sends no backlog.
    await due("every");
    await setPause("pause");
    try {
      await runAlarm(site);
    } finally {
      await setPause("off");
    }
    expect(seen).toHaveLength(1);
    expect((await crons())[0]!.nextRunAt).toBeGreaterThan(Date.now());

    // A queue cron queues its call; a failed attempt retries on the same alarm as the crons.
    up = false;
    await due("nightly");
    await runAlarm(site);
    const [delivery] = await deliveries();
    expect(delivery).toMatchObject({ hook: "queued", createdBy: null });
    await runAlarm(site);
    const [retrying] = await deliveries();
    expect(retrying).toMatchObject({ status: "retrying", attempts: 1 });
    const nextEvery = (await crons()).find((cron) => cron.name === "every")!.nextRunAt;
    expect(await alarm()).toBe(Math.min(Number(retrying!["nextRetryAt"]), nextEvery));
    await due("every", Date.now() + 5_000);
    expect(
      await runInDurableObject(site, async (instance: SiteDO) => {
        await instance.syncCrons(cardId, [{ name: "every", schedule: hourly }]);
        return (await instance.crons()).map((cron) => cron.name);
      }),
    ).toEqual(["every"]);

    // A configure without crons removes them; the alarm then serves only the retry.
    await made(
      "site.configure",
      { cardId, active: { hooks: { queued: toApp("app-cron", { delivery: "queue" }) } } },
      "changeId",
    );
    expect(await crons()).toEqual([]);
    // The alarm only moves earlier, so an early one may still come; it runs nothing and plans the retry only.
    await runAlarm(site);
    expect(await alarm()).toBe(Number(retrying!["nextRetryAt"]));
    expect(bodies).toHaveLength(2);
  });

  it("refuses a cron whose hook the config does not hold", async () => {
    const { cardId } = await board("cron-config", null);
    const answer = await op("site.configure", {
      cardId,
      active: { crons: { daily: { schedule: "0 0 * * *", hook: "none" } } },
    });
    expect(answer.error?.code).toBe("invalid");
  });
});

describe("the Active Site client module", () => {
  it("serves /_kitshn/sdk.js as a cacheable ES module on any Active Site", async () => {
    const { host } = await board("sdk", { state: true });
    const response = await visit(host, "/_kitshn/sdk.js", null);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe(SDK_SOURCE);
    expect((await visit(host, "/_kitshn/sdk.js", null, { method: "POST" })).status).toBe(405);
  });

  it("refuses anonymous callers on inbound wire webhooks and throttles wrong secrets before compare", async () => {
    const vaultId = await vault({ K: "real-secret" });
    const { host, cardId } = await board("in-hardened", {
      kv: true,
      collections: { events: { rules: { create: "control" } } },
      inbound: {
        ev: { auth: "wire", target: { kind: "collection", collection: "events" } },
        hook: {
          auth: { secretStore: { storeId: vaultId, key: "K" } },
          target: { kind: "kv", key: "last" },
          rateLimit: { max: 2, windowSec: 60 },
        },
      },
    } as never);
    // Even if everyone has `use` on the site, anonymous callers are refused on `auth: "wire"`.
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who: "everyone",
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );
    const anonWire = await visit(host, "/_kitshn/in/ev", null, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 1 }),
    });
    expect(await errorCode(anonWire)).toEqual([401, "sign-in"]);

    // Wrong secrets are counted by rateLimit before compare, so a 3rd attempt hits 429.
    const guess = () =>
      visit(host, "/_kitshn/in/hook", null, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong",
          "cf-connecting-ip": "198.51.100.7",
        },
        body: JSON.stringify({ x: 1 }),
      });
    expect((await guess()).status).toBe(401);
    expect((await guess()).status).toBe(401);
    expect((await guess()).status).toBe(429);
  });
});

describe("the passkey login of an Active Site (K-415)", () => {
  // As on a live kitshn, the owner's Wire on the Room kitshn needs a passkey, so the owner is no plain writer. It turns
  // on after the setup, whose ops would otherwise need the passkey route.
  const ownerPasskey = async (on: boolean) => {
    await runInDurableObject(kernel(), (_, state) => {
      state.storage.sql.exec("UPDATE wires SET needs_passkey = ? WHERE id = 'w-owner-kitshn'", on ? 1 : 0);
    });
  };
  beforeEach(() =>
    runInDurableObject(kernel(), (instance) => {
      // Cloudflare says that this login asks for a passkey (`v3-external-projection.test.ts` has what it checks).
      const machineAccess = {
        interval: () => ({ after: 0, before: Infinity, emails: null }),
        recheck: () => {},
        refresh: () => {},
        pending: null,
      };
      Object.assign((instance as unknown as { bridge(): object }).bridge(), { machineAccess });
    }),
  );
  afterEach(() => ownerPasskey(false));

  const passkeyWire = (cardId: string, who: string) =>
    made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who,
        level: "use",
        ops: null,
        needsPasskey: true,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );

  /**
   * A site whose writer Dana holds a `use` Wire that needs a passkey; Erin is a known person with no Wire. Public unless
   * `private`, and with no plain writer unless `plainOwner` keeps the owner's Wire plain. `cf_objects` holds its passkey
   * login app, as the reconciler leaves it, a policy row with the same key, and the app of another card whose key
   * names this host's passkey path, as a forged hostname would make it.
   */
  async function passkeySite(
    name: string,
    options: { private?: boolean; plainOwner?: boolean; active?: ActiveConfig } = {},
  ) {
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
    if (options.private !== true) await wire(cardId, "everyone", "view");
    const dana = `dana-${name}@example.com`;
    const danaId = await person(dana);
    await passkeyWire(cardId, danaId);
    const erin = `erin-${name}@example.com`;
    await person(erin);
    await made("site.configure", { cardId, active: options.active ?? { state: true } }, "changeId");
    const aud = { passkey: `passkey-aud-${name}`, stray: `stray-aud-${name}`, forged: `forged-aud-${name}` };
    await runInDurableObject(kernel(), (_, state) => {
      const row = "INSERT INTO cf_objects (kind, key, desired, applied) VALUES (?, ?, NULL, ?)";
      const domain = `${host}/_kitshn/login/passkey`;
      const key = `${cardId}:${domain}`;
      const applied = (id: string, value: string) => JSON.stringify({ id, aud: value });
      const policies = [{ id: `policy-${name}` }];
      state.storage.sql.exec(
        "INSERT INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, ?, ?)",
        key,
        JSON.stringify({ domain, policyKeys: ["people-passkey"] }),
        JSON.stringify({
          id: `app-${name}`,
          aud: aud.passkey,
          revoke: false,
          body: { domain, policies },
        }),
      );
      state.storage.sql.exec(row, "access_policy", key, applied(`policy-${name}`, aud.stray));
      state.storage.sql.exec(
        row,
        "access_app",
        `other:${host}/_kitshn/login/passkey`,
        applied("forged", aud.forged),
      );
    });
    if (options.plainOwner !== true) await ownerPasskey(true);
    return { host, cardId, dana, danaId, erin, aud };
  }

  const call = (host: string, path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://${host}${path}`, { redirect: "manual", ...init, headers }), v3Env);
  const cookie = async (
    aud: string,
    email: string,
    name = "__Host-kitshn-login-token",
    issuedAt?: number,
  ) => ({
    cookie: `${name}=${await accessToken(aud, { email }, issuedAt === undefined ? {} : { issuedAt })}`,
  });
  const post = (
    host: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
    method = "POST",
  ) =>
    call(
      host,
      path,
      { ...headers, origin: `https://${host}`, "x-kitshn-requested": "1" },
      {
        method,
        body: JSON.stringify(body),
      },
    );
  const putState = (host: string, headers: Record<string, string>) =>
    post(host, "/_kitshn/state", headers, { a: 1 }, "PUT");
  const meOf = async (host: string, headers: Record<string, string>) =>
    (await json(await call(host, "/_kitshn/me", headers))).body;
  const STEP = "__Host-kitshn-passkey-token";

  it("sends /_kitshn/login on to the passkey path when only a passkey login helps, and keeps next on the site", async () => {
    const { host, dana, aud } = await passkeySite("pk-redirect");
    for (const bad of ["//evil.com", "https://evil.com", "/\\evil.com"]) {
      expect((await call(host, `/_kitshn/login?next=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
      expect((await call(host, `/_kitshn/login/passkey?next=${encodeURIComponent(bad)}`)).status, bad).toBe(
        400,
      );
    }
    const onward = await call(host, "/_kitshn/login?next=/room");
    expect([onward.status, onward.headers.get("location")]).toEqual([
      302,
      "/_kitshn/login/passkey?next=%2Froom",
    ]);
    // A plain login of Dana gets the same answer: only her passkey Wire lets her write.
    const plain = await call(host, "/_kitshn/login?next=/room", await cookie(await hostAud(host), dana));
    expect(plain.headers.get("location")).toBe("/_kitshn/login/passkey?next=%2Froom");
    // Without a passkey token, `/_kitshn/login/passkey` answers 403 instead of looping back to `next`.
    expect((await call(host, "/_kitshn/login/passkey?next=/room")).status).toBe(403);
    expect(
      (await call(host, "/_kitshn/login/passkey?next=/room", await cookie(await hostAud(host), dana))).status,
    ).toBe(403);
    // With a verified passkey token, it copies the token to the host cookie and returns to `next`.
    const back = await call(host, "/_kitshn/login/passkey?next=/room", await cookie(aud.passkey, dana));
    expect([back.status, back.headers.get("location")]).toEqual([302, "/room"]);
    expect(back.headers.get("set-cookie")).toContain(`${STEP}=`);
  });

  it("lets a passkey writer of a site with plain writers too start at /_kitshn/login", async () => {
    const { host, dana } = await passkeySite("pk-mixed", { plainOwner: true });
    // The plain app answers /_kitshn/login for every writer, so an anonymous visitor is sent there.
    expect((await json(await putState(host, {}))).body).toMatchObject({ login: "/_kitshn/login" });
    // Access lets Dana into the plain app with a plain login; the Worker sends her on to the passkey path.
    const plain = await call(host, "/_kitshn/login?next=/room", await cookie(await hostAud(host), dana));
    expect([plain.status, plain.headers.get("location")]).toEqual([
      302,
      "/_kitshn/login/passkey?next=%2Froom",
    ]);
  });

  it("names the passkey path in a refusal, to a visitor and to a plain login that a passkey would let in", async () => {
    const { host, dana, erin } = await passkeySite("pk-refuse");
    expect(await json(await putState(host, {}))).toMatchObject({
      status: 401,
      body: { error: { code: "sign-in" }, login: "/_kitshn/login/passkey" },
    });
    expect(await json(await putState(host, await cookie(await hostAud(host), dana)))).toMatchObject({
      status: 401,
      body: { error: { code: "passkey" }, login: "/_kitshn/login/passkey" },
    });
    // A signed-in person whom no passkey helps gets the plain 403.
    expect((await putState(host, await cookie(await hostAud(host), erin))).status).toBe(403);
  });

  it("proves a passkey only with a token of this host's passkey login app, and keeps it in a host cookie", async () => {
    const { host, dana, aud } = await passkeySite("pk-proof");
    expect(await meOf(host, await cookie(await hostAud(host), dana))).toMatchObject({
      signedIn: true,
      level: "view",
      canUse: false,
      passkey: false,
    });
    // A policy row is no app, so its tag signs no one in (H1). Another card's app on this host's passkey path is an app
    // of this host, so it signs in, but proves no passkey.
    expect(await meOf(host, await cookie(aud.stray, dana))).toMatchObject({ signedIn: false });
    expect(await meOf(host, await cookie(aud.forged, dana))).toMatchObject({
      signedIn: true,
      passkey: false,
    });

    const token = await accessToken(aud.passkey, { email: dana });
    const signedIn = await call(host, "/_kitshn/login/passkey?next=/room", {
      "cf-access-jwt-assertion": token,
    });
    expect([signedIn.status, signedIn.headers.get("location")]).toEqual([302, "/room"]);
    const set =
      /^__Host-kitshn-passkey-token=(.+); Max-Age=(\d+); Path=\/; Secure; HttpOnly; SameSite=Lax$/.exec(
        signedIn.headers.get("set-cookie") ?? "",
      );
    expect(set?.[1]).toBe(token);
    // The cookie lives no longer than the token (5 minutes).
    expect(Number(set?.[2])).toBeGreaterThan(200);
    expect(Number(set?.[2])).toBeLessThanOrEqual(300);
    const step = { cookie: `${STEP}=${token}` };
    expect(await meOf(host, step)).toMatchObject({
      signedIn: true,
      level: "use",
      canUse: true,
      passkey: true,
    });
    expect((await putState(host, step)).status).toBe(200);
    // The audience decides, not the cookie name; and a passkey login wins over a newer plain one of the same person.
    expect(await meOf(host, await cookie(aud.passkey, dana))).toMatchObject({ level: "use" });
    const newerPlain = (
      await cookie(await hostAud(host), dana, "__Host-kitshn-login-token", Math.floor(Date.now() / 1000) + 30)
    ).cookie;
    expect(await meOf(host, { cookie: `${step.cookie}; ${newerPlain}` })).toMatchObject({ level: "use" });
    // A signed-in passkey caller goes straight back from /_kitshn/login.
    expect((await call(host, "/_kitshn/login?next=/room", step)).headers.get("location")).toBe("/room");
  });

  it("copies only a passkey token that the Worker verified, never the raw Access header", async () => {
    const { host, dana, aud } = await passkeySite("pk-copy");
    const plainHeader = {
      "cf-access-jwt-assertion": await accessToken(await hostAud(host), { email: dana }),
    };
    expect((await call(host, "/_kitshn/login/passkey", plainHeader)).headers.get("set-cookie")).toBeNull();
    const token = await accessToken(aud.passkey, { email: dana });
    const forged = await call(host, "/_kitshn/login/passkey", {
      "cf-access-jwt-assertion": "forged.header.value",
      cookie: `${STEP}=${token}`,
    });
    expect(forged.headers.get("set-cookie")).toMatch(new RegExp(`^${STEP}=${token};`));
  });

  it("does not take a login of another site's app, not even a passkey login (H1)", async () => {
    const a = await passkeySite("pk-site-a", { plainOwner: true });
    const b = await passkeySite("pk-site-b", { plainOwner: true });
    // A valid token of the passkey app of b, replayed on a, signs no one in: a takes the tokens of its own apps only.
    expect(await meOf(a.host, await cookie(b.aud.passkey, a.dana))).toMatchObject({
      signedIn: false,
      passkey: false,
    });
    expect(await meOf(a.host, await cookie(await hostAud(b.host), a.dana))).toMatchObject({
      signedIn: false,
    });
    expect(await meOf(b.host, await cookie(b.aud.passkey, b.dana))).toMatchObject({
      level: "use",
      passkey: true,
    });
  });

  it("lets a newer login of another person win over an older passkey cookie, and signs out at /_kitshn/logout", async () => {
    const { host, dana, erin, aud } = await passkeySite("pk-switch");
    const now = Math.floor(Date.now() / 1000);
    const older = (await cookie(aud.passkey, dana, STEP, now - 60)).cookie;
    const newer = (await cookie(await hostAud(host), erin, "__Host-kitshn-login-token", now)).cookie;
    expect(await meOf(host, { cookie: `${older}; ${newer}` })).toMatchObject({
      passkey: false,
      level: "view",
    });
    expect((await meOf(host, { cookie: `${older}; ${newer}` }))["principalId"]).not.toBeNull();
    expect((await meOf(host, { cookie: older }))["passkey"]).toBe(true);

    const danaFreshPlain = (await cookie(await hostAud(host), dana, "__Host-kitshn-login-token", now)).cookie;
    const erinMid = (await cookie(await hostAud(host), erin, "__Host-kitshn-login-token", now - 30)).cookie;
    // Order-independent: Dana's freshest token is newer than Erin's, so Dana keeps her passkey login regardless of order.
    for (const joined of [
      `${older}; ${erinMid}; ${danaFreshPlain}`,
      `${danaFreshPlain}; ${older}; ${erinMid}`,
      `${erinMid}; ${older}; ${danaFreshPlain}`,
    ]) {
      expect(await meOf(host, { cookie: joined })).toMatchObject({ passkey: true, level: "use" });
    }

    const out = await call(host, "/_kitshn/logout", { cookie: older });
    expect([out.status, out.headers.get("location")]).toEqual([302, "/cdn-cgi/access/logout"]);
    expect(out.headers.getSetCookie()).toEqual([
      `${STEP}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
      "__Host-kitshn-login-token=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax",
      "CF_Authorization=; Max-Age=0; Path=/_kitshn/login/passkey; Secure; HttpOnly; SameSite=Lax",
    ]);
    expect((await call(host, "/_kitshn/logout", {}, { method: "POST" })).status).toBe(405);
  });

  it("keeps a plain login in a host cookie, and takes it from there only", async () => {
    const { host, dana, erin, aud } = await passkeySite("pk-plain", { plainOwner: true });
    const now = Math.floor(Date.now() / 1000);
    const token = await accessToken(await hostAud(host), { email: erin }, { issuedAt: now });
    const back = await call(host, "/_kitshn/login?next=/room", { "cf-access-jwt-assertion": token });
    expect([back.status, back.headers.get("location")]).toEqual([302, "/room"]);
    const [set] = back.headers.getSetCookie();
    expect(set).toMatch(
      new RegExp(
        `^__Host-kitshn-login-token=${token}; Max-Age=\\d+; Path=/; Secure; HttpOnly; SameSite=Lax$`,
      ),
    );
    const own = set!.split(";")[0]!;
    const mine = await meOf(host, { cookie: own });
    expect(mine).toMatchObject({ signedIn: true, level: "view" });
    // The cookie of Access itself counts for nobody on a public Site.
    const other = await cookie(await hostAud(host), dana, "CF_Authorization", now + 30);
    expect(await meOf(host, other)).toMatchObject({ signedIn: false });
    const both = await meOf(host, { cookie: `${own}; ${other.cookie}` });
    expect(both["principalId"]).toBe(mine["principalId"]);

    // An older passkey login of the same person stays, and the new plain one gets a cookie of its own.
    const passkey = await cookie(aud.passkey, dana, STEP, now - 60);
    const plain = await accessToken(await hostAud(host), { email: dana }, { issuedAt: now });
    const again = await call(host, "/_kitshn/login", { ...passkey, "cf-access-jwt-assertion": plain });
    expect(again.headers.getSetCookie().map((each) => each.split(";")[0])).toEqual([
      `__Host-kitshn-login-token=${plain}`,
    ]);
  });

  it("takes no cookie whose name only looks like the one of the host", async () => {
    const { host, dana, erin } = await passkeySite("pk-look", { plainOwner: true });
    const now = Math.floor(Date.now() / 1000);
    const own = await cookie(await hostAud(host), erin, "__Host-kitshn-login-token", now);
    const mine = (await meOf(host, own))["principalId"];
    const seen: Record<string, unknown> = {};
    for (const space of ["\u2000", "\u00a0", "\u0085", "\ufeff", "\u3000"]) {
      const other = (await cookie(await hostAud(host), dana, space + "__Host-kitshn-login-token", now + 30))
        .cookie;
      const got = (await call(host, "/_kitshn/me", { cookie: own.cookie + "; " + other }).then(
        (r) => r.json(),
        (e: Error) => ({ principalId: "refused: " + e.message }),
      )) as { principalId: unknown };
      seen[space.codePointAt(0)!.toString(16)] = got.principalId === mine ? "mine" : got.principalId;
    }
    expect(seen).toEqual({ "2000": "mine", a0: "mine", "85": "mine", feff: "mine", "3000": "mine" });
  });

  it("is the person whom Access names in the header, whatever cookie comes along", async () => {
    const { host, dana, erin, aud } = await passkeySite("pk-header", { plainOwner: true });
    const now = Math.floor(Date.now() / 1000);
    const header = {
      "cf-access-jwt-assertion": await accessToken(await hostAud(host), { email: erin }, { issuedAt: now }),
    };
    const { principalId } = await meOf(host, header);
    for (const name of [STEP, "__Host-kitshn-login-token", "CF_Authorization"]) {
      const newer = await cookie(name === STEP ? aud.passkey : await hostAud(host), dana, name, now + 30);
      expect((await meOf(host, { ...header, ...newer }))["principalId"], name).toBe(principalId);
    }
    // A passkey login of the same person still counts.
    const plain = {
      "cf-access-jwt-assertion": await accessToken(await hostAud(host), { email: dana }, { issuedAt: now }),
    };
    const passkey = await cookie(aud.passkey, dana, STEP, now - 60);
    expect(await meOf(host, { ...plain, ...passkey })).toMatchObject({ passkey: true });
  });

  it("sends a plain login of a private site to the passkey path when only a passkey opens it", async () => {
    const { host, dana, erin, aud } = await passkeySite("pk-private", { private: true });
    const page = await call(host, "/notes?x=1", await cookie(await hostAud(host), dana));
    expect([page.status, page.headers.get("location")]).toEqual([
      302,
      "/_kitshn/login/passkey?next=%2Fnotes%3Fx%3D1",
    ]);
    expect((await call(host, "/", await cookie(await hostAud(host), dana))).headers.get("location")).toBe(
      "/_kitshn/login/passkey?next=%2F",
    );
    // A path starting with `//` falls back to `/` instead of redirecting into a 400 on `safeNext`.
    expect(
      (await call(host, "//evil.com/x", await cookie(await hostAud(host), dana))).headers.get("location"),
    ).toBe("/_kitshn/login/passkey?next=%2F");
    // A passkey does not help Erin, and a passkey login of Dana reads the site.
    expect((await call(host, "/", await cookie(await hostAud(host), erin))).status).toBe(403);
    expect([302, 403]).not.toContain((await call(host, "/", await cookie(aud.passkey, dana))).status);
  });

  it("keeps op buttons at passkey: false even with a site passkey cookie (K-1723, K-415)", async () => {
    await dev("/api/state");
    const target = await opTarget("pk-op-target");
    const { host, danaId, dana, aud } = await passkeySite("pk-op", {
      plainOwner: true,
      active: {
        ops: {
          status: {
            cardId: target,
            op: "site.kv_set",
            fixedInput: { key: "status" },
            allowInputKeys: ["value"],
          },
        },
      } as never,
    });
    await passkeyWire(target, danaId);
    const now = Math.floor(Date.now() / 1000);
    const pressed = await json(
      await post(host, "/_kitshn/op/status", await cookie(aud.passkey, dana, STEP, now - 60), {
        value: "fresh",
      }),
    );
    expect(pressed).toMatchObject({ status: 403 });
    expect(await targetKey(target, "status")).toBeNull();
  });
});

describe("Worker Active Site parity", () => {
  it("applies the shared policy to visitors and Members, including an expired Wire", async () => {
    const { host, cardId, emails } = await board("parity", testConfig);
    const people = {
      anonymous: null,
      view: emails.carol,
      use: emails.bob,
      owner: OWNER,
      expired: emails.ana,
    };
    for (const scenario of scenarios) {
      if (scenario.identity === "expired")
        await runInDurableObject(kernel(), (_, state) => {
          state.storage.sql.exec(
            "UPDATE wires SET ends_at = ? WHERE target_kind = 'card' AND target_id = ?",
            Date.now() - 1,
            cardId,
          );
        });
      await checkSite(scenario, (path, init) =>
        visit(host, path, people[scenario.identity], {
          ...init,
          headers: { ...Object.fromEntries(new Headers(init.headers)), origin: "https://" + host },
        }),
      );
    }
  });
});

describe("the SiteDO submission outbox", () => {
  const create = (id: string): RowWrite => ({
    collection: "orders",
    change: { kind: "create", id, data: { private: "row data" } },
    ifMatch: null,
    guard: { caller: { level: "use", principalId: "author" }, allow: "use", read: "use" },
    indexes: [],
  });
  const cause = { deliveryId: "parent", depth: 2 };
  const deliveriesOf = (cardId: string) =>
    runInDurableObject(kernel(), (_, state) =>
      state.storage.sql
        .exec<{ id: string; event: string }>(
          "SELECT id, event FROM deliveries WHERE json_extract(event, '$.subject') = ? ORDER BY depth",
          cardId,
        )
        .toArray()
        .map((row) => ({ id: row.id, event: JSON.parse(row.event) })),
    );

  it("spends one insert and one delete per submission, plus one update per hold", async () => {
    const site = v3Env.SITE_DO!.getByName("cost");
    await runInDurableObject(site, async (instance, state) => {
      const sql = state.storage.sql;
      const exec = sql.exec.bind(sql);
      const writes: [string, number][] = [];
      const spy = vi.spyOn(sql, "exec").mockImplementation((query, ...params) => {
        const cursor = exec(query, ...params);
        if (query.includes("site_outbox") && cursor.rowsWritten)
          writes.push([query.split(" ")[0]!, cursor.rowsWritten]);
        return cursor;
      });
      const set = state.storage.setAlarm.bind(state.storage);
      const alarm = vi.spyOn(state.storage, "setAlarm").mockImplementation(() => set(Date.now() + 60_000));
      try {
        await instance.writeRow(create("one"), "cost", null);
        await instance.writeRow(create("two"), "cost", null);
        await drainSubmissions(sql, async () => "budget", 20);
        await drainSubmissions(sql, async () => "ack", 20);
        expect(writes).toEqual([
          ["INSERT", 1],
          ["INSERT", 1],
          ["UPDATE", 1],
        ]);
        // Only the first event has a hold. The next due alarm drains one bounded batch at a time.
        exec("UPDATE site_outbox SET due=0");
        await drainSubmissions(sql, async () => "ack", 1);
        expect(nextSubmission(sql)).toBe(0);
        await drainSubmissions(sql, async () => "ack", 1);
        expect(nextSubmission(sql)).toBeNull();
        expect(writes.slice(3)).toEqual([
          ["DELETE", 1],
          ["DELETE", 1],
        ]);
      } finally {
        spy.mockRestore();
        alarm.mockRestore();
      }
    });
  });

  it("leaves no alarm on refusal and no committed rows if the alarm fails", async () => {
    const site = v3Env.SITE_DO!.getByName("failed-wake");
    await runInDurableObject(site, async (instance, state) => {
      const write = create("one");
      expect(
        await instance.writeRow({ ...write, guard: { ...write.guard, allow: "none" } }, "failed-wake", cause),
      ).toEqual({ ok: false, reason: "refused" });
      expect(await state.storage.getAlarm()).toBeNull();
      const alarm = vi.spyOn(state.storage, "setAlarm").mockRejectedValueOnce(new Error("cannot arm"));
      try {
        await expect(instance.writeRow(write, "failed-wake", cause)).rejects.toThrow("cannot arm");
      } finally {
        alarm.mockRestore();
      }
      expect(await instance.getRow("orders", "one")).toBeNull();
      expect(nextSubmission(state.storage.sql)).toBeNull();
    });
  });

  it("rolls back the row when the event cannot be recorded", async () => {
    const site = v3Env.SITE_DO!.getByName("atomic");
    await runInDurableObject(site, async (instance, state) => {
      const sql = state.storage.sql;
      const exec = sql.exec.bind(sql);
      const spy = vi.spyOn(sql, "exec").mockImplementation((query, ...params) => {
        if (query.startsWith("INSERT INTO site_outbox")) throw new Error("outbox unavailable");
        return exec(query, ...params);
      });
      try {
        await expect(instance.writeRow(create("one"), "atomic", cause)).rejects.toThrow("outbox unavailable");
      } finally {
        spy.mockRestore();
      }
      expect(await instance.getRow("orders", "one")).toBeNull();
      expect(sql.exec("SELECT * FROM site_outbox").toArray()).toEqual([]);
    });
  });

  it("retains the same id, time and cause after a lost acknowledgement, then fences a stale reply", async () => {
    const site = v3Env.SITE_DO!.getByName("retry");
    await runInDurableObject(site, async (instance, state) => {
      const sql = state.storage.sql;
      // Keep the first wake in the future while the test controls the interrupted RPC.
      const set = state.storage.setAlarm.bind(state.storage);
      const spy = vi.spyOn(state.storage, "setAlarm").mockImplementation(() => set(Date.now() + 60_000));
      try {
        const first = await instance.writeRow(create("one"), "retry", cause);
        if (!first.ok || !first.row) throw new Error("missing row");
        expect(await state.storage.getAlarm()).not.toBeNull();
        expect(await instance.writeRow(create("one"), "retry", cause)).toMatchObject({ reason: "exists" });
        const attempts: SiteSubmission[] = [];
        await drainSubmissions(
          sql,
          async (event) => {
            attempts.push(event);
            throw new Error("lost reply");
          },
          20,
        );
        expect(attempts).toEqual([
          {
            siteId: "retry",
            id: expect.any(String),
            rowId: "one",
            collection: "orders",
            cause,
            time: first.row.createdAt,
          },
        ]);
        expect(nextSubmission(sql)).toBeGreaterThan(Date.now());
        await drainSubmissions(
          sql,
          async (event) => {
            attempts.push(event);
            return "ack";
          },
          20,
        );
        expect(attempts).toHaveLength(1);
        sql.exec("UPDATE site_outbox SET due = 0");
        await drainSubmissions(
          sql,
          async (event) => {
            attempts.push(event);
            await instance.purgeAll();
            await instance.writeRow(create("one"), "retry", cause);
            return "ack";
          },
          1,
        );
        expect(attempts[1]).toEqual(attempts[0]);
        await drainSubmissions(
          sql,
          async (event) => {
            attempts.push(event);
            return "ack";
          },
          20,
        );
        expect(attempts).toHaveLength(3);
        expect(attempts[2]!.id).not.toBe(attempts[0]!.id);
        expect(nextSubmission(sql)).toBeNull();
        expect(await instance.runQuery("SELECT * FROM 'SITE_OUTBOX'", {})).toHaveProperty("problem");
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("carries the parent delivery through site.rows_mutate and the alarm back into the kernel", async () => {
    const { host, cardId, emails } = await board("cause-site", {
      state: true,
      collections: { orders: {}, receipts: {} },
    });
    const subscribe = async (collection: string, action: string, input: Record<string, unknown>) => {
      const result = await op("subscriptions.create", {
        on: "site.submitted",
        where: { subject: cardId, match: { collection } },
        handler: { kind: "op", op: action, input: { cardId, ...input } },
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    };
    await subscribe("orders", "site.rows_mutate", {
      action: "create",
      collection: "receipts",
      id: "receipt",
      data: {},
    });
    await subscribe("receipts", "site.kv_get", { key: "state" });
    expect((await write(host, "/_kitshn/data/orders?id=order", emails.ana, "POST", {})).status).toBe(201);
    const site = v3Env.SITE_DO!.getByName(cardId);
    for (let i = 0; i < 30; i++) {
      await runAlarm(site);
      if ((await deliveriesOf(cardId)).length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const rows = await deliveriesOf(cardId);
    expect(rows).toMatchObject([
      { event: { data: { collection: "orders", rowId: "order" }, depth: 0, causationId: null } },
      { event: { data: { collection: "receipts", rowId: "receipt" }, depth: 1, causationId: rows[0]?.id } },
    ]);
  });

  it("holds browser, inbound and op creations until midnight UTC and drains without another write", async () => {
    const { host, cardId, emails } = await board("budget-site", {
      collections: { orders: {} },
      inbound: { orders: { auth: "wire", target: { kind: "collection", collection: "orders" } } },
    } as ActiveConfig);
    const site = v3Env.SITE_DO!.getByName(cardId);
    const sub = await op("subscriptions.create", {
      on: "site.submitted",
      where: { subject: cardId },
      handler: { kind: "op", op: "site.kv_get", input: { cardId, key: "state" } },
    });
    expect(sub.ok, JSON.stringify(sub)).toBe(true);
    const now = Date.now();
    const midnight = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    const budget = (used: number) =>
      runInDurableObject(kernel(), (_, state) =>
        putMeta(state.storage.sql, `event_rows:${new Date(now).toISOString().slice(0, 10)}`, String(used)),
      );
    await budget(EVENT_ROWS_PER_DAY);
    const response = await write(host, "/_kitshn/data/orders?id=browser", emails.ana, "POST", { n: 1 });
    expect(response.status).toBe(201);
    await runAlarm(site);
    expect(await runInDurableObject(site, (_, state) => state.storage.getAlarm())).toBe(midnight);
    const hook = await inbound(
      host,
      "orders",
      { n: 2 },
      {
        cookie:
          "__Host-kitshn-login-token=" + (await accessToken(await hostAud(host), { email: emails.ana })),
      },
    );
    expect(hook.status).toBe(201);
    const created = await op("site.rows_mutate", {
      cardId,
      collection: "orders",
      action: "create",
      id: "agent",
      data: { n: 3 },
    });
    expect(created.ok).toBe(true);
    const events = await runInDurableObject(site, (_, state) =>
      state.storage.sql
        .exec<{ event: string }>("SELECT event FROM site_outbox ORDER BY position")
        .toArray()
        .map((row) => JSON.parse(row.event) as SiteSubmission),
    );
    expect(events.map((event) => event.rowId)).toEqual([
      "browser",
      ((await hook.json()) as { id: string }).id,
      "agent",
    ]);
    expect(new Set(events.map((event) => event.id)).size).toBe(3);
    expect(await runInDurableObject(site, (_, state) => state.storage.getAlarm())).toBe(midnight);
    await budget(0);
    // Move the persisted deadline instead of changing the worker clock or making another request.
    await runInDurableObject(site, (_, state) => {
      state.storage.sql.exec("UPDATE site_outbox SET due = 0");
    });
    await runAlarm(site);
    expect(await runInDurableObject(site, (_, state) => nextSubmission(state.storage.sql))).toBeNull();
    const deliveries = (await deliveriesOf(cardId)).map((row) => row.event);
    expect(deliveries).toHaveLength(3);
    for (const event of events)
      expect(deliveries).toContainEqual(
        expect.objectContaining({
          id: event.id,
          time: event.time,
          subject: cardId,
          type: "site.submitted",
          data: { collection: "orders", rowId: event.rowId },
        }),
      );
  });
});

describe("a Wire to Anyone who signs in (access/signed-in)", () => {
  const rules = { read: "author | control", create: "use", update: "author", delete: "author" } as const;
  const active: ActiveConfig = {
    state: true,
    kv: true,
    collections: { asks: { rules }, own: { rules: { read: "control", create: "control" } } },
  };
  const [eve, mallory] = ["Eve@elsewhere.example", "mallory@elsewhere.example"];
  const me = async (host: string, who: Who) => (await json(await visit(host, "/_kitshn/me", who))).body;
  const add = (host: string, who: Who, name = "asks") =>
    write(host, `/_kitshn/data/${name}`, who, "POST", { a: 1 });
  const share = (cardId: string, extra: Record<string, unknown> = {}) =>
    made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who: KERNEL_SETS.signedIn.id,
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
        ...extra,
      },
      "wireId",
    );

  it("gives each verified login the level of the Wire on this public Site, as an author that names no one", async () => {
    const { host, cardId, emails, leaves } = await board("signed-in", active);
    // Off by default: Access proved an email, but nobody gave it anything.
    expect(await me(host, eve!)).toMatchObject({ signedIn: false, level: "view" });
    expect((await add(host, eve!)).status).toBe(401);

    const wireId = await share(cardId);
    const visitor = await me(host, eve!);
    expect(visitor).toMatchObject({
      signedIn: true,
      principalId: expect.stringMatching(/^visitor-[0-9a-f]{40}$/),
      name: null,
      kind: "visitor",
      sets: [],
      level: "use",
      canControl: false,
      passkey: false,
    });
    expect(JSON.stringify(visitor).toLowerCase()).not.toContain("elsewhere");
    expect((await me(host, eve!.toLowerCase()))["principalId"]).toBe(visitor["principalId"]);
    expect((await me(host, mallory!))["principalId"]).not.toBe(visitor["principalId"]);

    // Each visitor reads and changes only their own rows, and never reaches control.
    const row = (await (await add(host, eve!)).json()) as { id: string; createdBy: string };
    expect(row.createdBy).toBe(visitor["principalId"]);
    expect((await visit(host, `/_kitshn/data/asks/${row.id}`, eve!)).status).toBe(200);
    expect((await visit(host, `/_kitshn/data/asks/${row.id}`, mallory!)).status).toBe(403);
    expect((await write(host, `/_kitshn/data/asks/${row.id}`, mallory!, "DELETE")).status).toBe(403);
    expect((await add(host, eve!, "own")).status).toBe(403);
    expect((await write(host, "/_kitshn/kv/me/x", eve!, "PUT", 1)).status).toBe(200);
    expect((await visit(host, "/_kitshn/kv/me/x", mallory!)).status).toBe(404);

    // A Member with only view signs in as themselves and holds use too. An anonymous visitor gains nothing.
    expect(await me(host, emails.carol)).toMatchObject({
      principalId: leaves.carol,
      kind: "person",
      level: "use",
    });
    expect(await me(host, null)).toMatchObject({ signedIn: false, level: "view" });
    expect((await add(host, null)).status).toBe(401);

    // The same email is another author on another site, and holds nothing on a site with no such Wire.
    const other = await board("signed-in-too", { state: true });
    await share(other.cardId);
    expect((await me(other.host, eve!))["principalId"]).not.toBe(visitor["principalId"]);
    const plain = await board("signed-in-off", { state: true });
    expect(await me(plain.host, eve!)).toMatchObject({ signedIn: false, level: "view" });

    try {
      await setPause("pause");
      expect((await add(host, eve!)).status).toBe(503);
      await setPause("lockdown");
      expect(await me(host, eve!)).toMatchObject({ signedIn: false, level: null });
    } finally {
      await setPause("off");
    }

    await made("wire.delete", { wireId }, "changeId");
    expect((await add(host, eve!)).status).toBe(401);
    expect((await visit(host, `/_kitshn/data/asks/${row.id}`, eve!)).status).toBe(401);
  });

  it("opens a private Site and its pages, and closes them at the end date, in a Pause and in Lockdown", async () => {
    await dev("/api/state");
    const host = "signed-in-private.example.com";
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
    await made("site.configure", { cardId, active: { state: true } }, "changeId");
    const page = async (who: Who) => {
      const answer = await visit(host, "/", who);
      await answer.body?.cancel();
      return answer.status;
    };
    const closed = await page(eve!);
    expect(closed).not.toBe(404);
    expect(await me(host, eve!)).toMatchObject({ signedIn: false, level: null });

    const endsAt = Date.now() + 3_600_000;
    await share(cardId, { level: "view", endsAt });
    expect(await me(host, eve!)).toMatchObject({ signedIn: true, kind: "visitor", level: "view" });
    // No file is published, so whoever may read the page learns that nothing is there.
    expect(await page(eve!)).toBe(404);
    expect(await page(null)).toBe(await page(null));
    expect(await page(null)).not.toBe(404);
    expect(await me(host, null)).toMatchObject({ signedIn: false, level: null });
    expect((await write(host, "/_kitshn/state", eve!, "PUT", { x: 1 })).status).toBe(403);
    for (const mode of ["pause", "lockdown"] as const) {
      await setPause(mode);
      try {
        expect(await page(eve!), mode).toBe(closed);
        expect((await visit(host, "/_kitshn/state", eve!)).status, mode).not.toBe(200);
      } finally {
        await setPause("off");
      }
    }
    // The calls above take as long as they need, and the end comes by the clock alone.
    const real = Date.now;
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockImplementation(() => real() + 3_500_000);
      expect(await me(host, eve!)).toMatchObject({ signedIn: true });
      clock.mockImplementation(() => real() + 3_600_000);
      expect(await me(host, eve!)).toMatchObject({ signedIn: false, level: null });
      expect(await page(eve!)).toBe(closed);
    } finally {
      clock.mockRestore();
    }
  });

  it("limits each write of a caller with no Member, and all of them together for a day", async () => {
    const { host, cardId, emails } = await board("signed-in-limits", active);
    await share(cardId);
    for (const [route, call] of Object.entries({
      kv: (who: Who) => write(host, "/_kitshn/kv/me/x", who, "PUT", 1),
      state: (who: Who) => write(host, "/_kitshn/state", who, "PUT", 1),
      data: (who: Who) => add(host, who),
    })) {
      const [first, last, next] = await upToLimit(cardId, DEFAULT_PUBLIC_RATE_LIMIT.max, () => call(eve!));
      expect([first! < 300, last! < 300, next], route).toEqual([true, true, 429]);
      expect((await call(mallory!)).status, route).toBeLessThan(300);
      // Reads and Members have no such limit.
      expect((await call(emails.bob)).status, route).toBeLessThan(300);
    }
    expect((await visit(host, "/_kitshn/state", eve!)).status).toBe(200);

    const site = v3Env.SITE_DO!.getByName(cardId);
    await runInDurableObject(site, (_, state) => {
      const { writes } = state.storage.sql
        .exec<{ writes: number }>("SELECT writes FROM site_receipts_signed_in")
        .one();
      // On each route two of Eve and one of Mallory.
      expect(writes).toBe(3 * 3);
      state.storage.sql.exec("UPDATE site_receipts_signed_in SET writes = ?", PER_DAY);
    });
    const full = await add(host, mallory!);
    expect(full.status).toBe(429);
    expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await add(host, emails.bob)).status).toBe(201);
    // The next UTC day starts again, and a refused write costs no row.
    await runInDurableObject(site, (_, state) => {
      state.storage.sql.exec("UPDATE site_receipts_signed_in SET day = '2020-01-01'");
    });
    expect((await add(host, mallory!)).status).toBe(201);

    // A day of the most writes stays near a quarter of the free plan's 100,000 rows.
    const cost = await runInDurableObject(site, (instance, state) => {
      const { data } = instance as unknown as { data: SiteData };
      const { sql } = state.storage;
      const exec = sql.exec.bind(sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const spy = vi.spyOn(sql, "exec").mockImplementation(((query: string, ...values: SqlStorageValue[]) => {
        const cursor = exec(query, ...values);
        cursors.push(cursor);
        return cursor;
      }) as typeof sql.exec);
      try {
        data.countVisitorWrite("ip:192.0.2.1");
        data.writeRow({
          collection: "asks",
          change: { kind: "create", id: null, data: { a: 1 } },
          ifMatch: null,
          guard: {
            caller: { level: "use", principalId: "visitor-x" as never },
            allow: "use",
            read: "control",
          },
          indexes: [],
        });
        return cursors.reduce((rows, cursor) => rows + cursor.rowsWritten, 0);
      } finally {
        spy.mockRestore();
      }
    });
    expect(cost).toBeGreaterThan(1);
    expect(cost * PER_DAY).toBeLessThanOrEqual(25_000);
  });

  it("limits a visitor also where the Site turned its own limit off, and on each recovery step", async () => {
    await hookToken("app-off");
    await appCard("app-off");
    const { host, cardId } = await board("signed-in-off-limits", {
      collections: { asks: { rules, createRateLimit: false } },
      uploads: { enabled: true },
      hooks: { submit: toApp("app-off", { rateLimit: false }) },
    } as never);
    await share(cardId);
    targets(() => new Response("{}"));
    const routes: Record<string, (who: Who) => Promise<Response>> = {
      create: (who) => add(host, who),
      hook: (who) => write(host, "/_kitshn/hook/submit", who, "POST", {}),
      cleanup: (who) => write(host, `/_kitshn/recovery/cleanup/${"a".repeat(20)}`, who, "DELETE"),
    };
    for (const [name, call] of Object.entries(routes)) {
      const [first, last, next] = await upToLimit(cardId, DEFAULT_PUBLIC_RATE_LIMIT.max, () => call(eve!));
      expect([first, last], name).not.toContain(429);
      expect(next, name).toBe(429);
    }
  });

  it("counts for the day only what the Site accepted, so refused calls take nothing from the others", async () => {
    await hookToken("app-refused");
    await appCard("app-refused");
    targets(() => new Response("{}"));
    const day = (cardId: string) =>
      runInDurableObject(v3Env.SITE_DO!.getByName(cardId), (_, state) => {
        const rows = state.storage.sql
          .exec<{ writes: number }>("SELECT writes FROM site_receipts_signed_in")
          .toArray();
        return rows[0]?.writes ?? 0;
      });
    const own = { collections: { asks: { rules, createRateLimit: { max: 2, windowSec: 60 } } } };
    const hooks = { hooks: { submit: toApp("app-refused") } };
    const cases: [
      string,
      unknown,
      "view" | "use",
      (host: string, i: number) => Promise<Response>,
      number[],
      number,
    ][] = [
      ["own-limit", own, "use", (host) => add(host, eve!), [201, 201, 429, 429], 2],
      [
        "hook",
        hooks,
        "use",
        (host) => write(host, "/_kitshn/hook/submit", eve!, "POST", {}),
        [200, 200, 429, 429],
        2,
      ],
      [
        "no-hook",
        hooks,
        "use",
        (host) => write(host, "/_kitshn/hook/nope", eve!, "POST", {}),
        [404, 404, 429, 429],
        0,
      ],
      [
        "notify-off",
        { state: true },
        "use",
        (host) => write(host, "/_kitshn/notify", eve!, "POST", { title: "x", body: "y" }),
        [404, 404, 429, 429],
        0,
      ],
      [
        "unknown",
        { state: true },
        "use",
        (host, i) => write(host, `/_kitshn/${i % 2 ? "recovery/" : ""}nope${i}`, eve!, "POST", {}),
        [404, 404, 429, 429],
        0,
      ],
      [
        "view-only",
        { state: true },
        "view",
        (host) => write(host, "/_kitshn/state", eve!, "PUT", 1),
        [403, 403, 429, 429],
        0,
      ],
    ];
    for (const [name, config, level, call, statuses, counted] of cases) {
      const { host, cardId } = await board(`refused-${name}`, config as ActiveConfig);
      await share(cardId, { level });
      let i = 0;
      const next = () => call(host, i++);
      // The limit of the collection counts with the row, so there each call is a real one.
      const seen =
        name === "own-limit"
          ? [(await next()).status, (await next()).status, (await next()).status]
          : await upToLimit(cardId, DEFAULT_PUBLIC_RATE_LIMIT.max, next);
      seen.push((await next()).status);
      expect({ name, seen, day: await day(cardId) }).toEqual({ name, seen: statuses, day: counted });
    }

    // A write with recovery makes several calls and counts once.
    const { host, cardId } = await board("refused-recovery", active);
    await share(cardId);
    const post = (path: string, body: unknown, extra = {}) =>
      write(host, `/_kitshn/recovery/${path}`, eve!, "POST", body, extra);
    const action = (await (await post("prepare", { action: "create", name: "asks" })).json()) as {
      id: string;
    };
    expect((await post("create/asks", { a: 1 }, { "x-kitshn-request-id": action.id })).status).toBe(201);
    expect((await post("check", { action: "create", name: "asks", id: action.id })).status).toBe(200);
    expect(await day(cardId)).toBe(1);
  });

  it("lets a friend make the last write of the day after refused calls of another visitor", async () => {
    const { host, cardId } = await board("signed-in-flood", active);
    await share(cardId);
    expect((await add(host, eve!)).status).toBe(201);
    await runInDurableObject(v3Env.SITE_DO!.getByName(cardId), (_, state) => {
      state.storage.sql.exec("UPDATE site_receipts_signed_in SET writes = ?", PER_DAY - 1);
    });
    const nope = () => write(host, "/_kitshn/nope", eve!, "POST", {});
    expect(await upToLimit(cardId, DEFAULT_PUBLIC_RATE_LIMIT.max, nope)).toEqual([404, 404, 429]);
    // One refused call that counted would have taken it.
    expect((await add(host, "friend@elsewhere.example")).status).toBe(201);
    expect((await add(host, "other@elsewhere.example")).status).toBe(429);
  });

  it("answers a saved write with success when its count fails", async () => {
    const { host, cardId } = await board("signed-in-uncounted", active);
    await share(cardId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const count = vi.spyOn(SiteDO.prototype, "countVisitorWrite").mockRejectedValue(new Error("restarted"));
    try {
      expect((await add(host, eve!)).status).toBe(201);
      expect(count).toHaveBeenCalledOnce();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("not counted"), expect.anything());
    } finally {
      count.mockRestore();
      logged.mockRestore();
    }
    const rows = await runInDurableObject(v3Env.SITE_DO!.getByName(cardId), (_, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rows").one(),
    );
    expect(rows.n).toBe(1);
  });

  it("takes no webhook call from a login with no Member", async () => {
    const { host, cardId } = await board("signed-in-webhook", {
      kv: true,
      inbound: { last: { auth: "wire", target: { kind: "kv", key: "last" } } },
    } as never);
    await share(cardId);
    const call = await inbound(
      host,
      "last",
      { sha: "abc" },
      { cookie: `__Host-kitshn-login-token=${await accessToken(await hostAud(host), { email: eve! })}` },
    );
    expect(await errorCode(call)).toEqual([403, "refused"]);
  });
});
