import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { getCard, putCard, putMeta } from "../src/v3/db/store.ts";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { secretsKey, writeSecret } from "../src/v3/kernel/secrets.ts";
import { personalScope, type ActiveConfig } from "../src/v3/shared/active-site.ts";
import { connectText, fingerprintOf, newMachineKey, signText } from "../src/v3/shared/machine.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

/** Active Sites slice 2: `/_kitshn/*` on a site host through the production Worker, with real Access tokens. */

const v3Env = env as unknown as V3Env;

beforeEach(() => stubAccessCerts());

type OpBody = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };

/** A call of the localhost dev identity (owner@example.com), which seeds the demo map on its first request. */
const dev = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`http://localhost${path}`, init), v3Env);

async function op(name: string, input: unknown): Promise<OpBody> {
  const response = await dev(`/op/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await response.json()) as OpBody;
}

async function made(name: string, input: unknown, field: string): Promise<string> {
  const answer = await op(name, input);
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return String(answer.data?.[field]);
}

const person = (email: string) =>
  made(
    "member.set",
    { memberId: null, name: email.split("@")[0], kind: "leaf", verifier: "person", externalId: email },
    "memberId",
  );

const wire = (cardId: string, who: string, level: "view" | "use" | "control") =>
  made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      level,
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    },
    "wireId",
  );

/**
 * A public site card (`everyone` views it) on `<name>.example.com`. Ana signs in with two emails behind one identity
 * and holds `use`; Bob holds `use` and sits in the set `crew`; Carol is a known person with no Wire of her own.
 */
async function board(name: string, active: ActiveConfig | null) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: host } },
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
    { memberId: null, name: "Ana", kind: "identity", leafIds: [leaves.ana, leaves.anaPhone] },
    "memberId",
  );
  const crew = await made(
    "member.set",
    { memberId: null, name: `crew-${name}`, kind: "set", memberIds: [leaves.bob] },
    "memberId",
  );
  await wire(cardId, identity, "use");
  await wire(cardId, crew, "use");
  if (active !== null) await made("site.configure", { cardId, active }, "changeId");
  return { host, cardId, emails, leaves, identity, crew };
}

type Who = string | null;

/** A request on the site host. A signed-in visitor carries the host cookie that the login app set. */
async function visit(host: string, path: string, who: Who, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (who !== null)
    headers.set("cookie", `CF_Authorization=${await accessToken("admin-aud", { email: who })}`);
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

const json = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as Record<string, unknown>,
});

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function openLive(host: string, who: Who) {
  const response = await visit(host, "/_kitshn/live", who, {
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

describe("a plain static site", () => {
  it("keeps /_kitshn/ as static paths, makes no SiteDO, and refuses uploads below _kitshn/", async () => {
    const { host, cardId } = await board("plain", null);
    for (const path of ["/_kitshn/me", "/_kitshn/state", "/_kitshn/kv/x"])
      expect((await visit(host, path, null)).status).toBe(404);
    expect(await siteObjectExists(cardId)).toBe(false);
    const upload = await dev("/op/files.publish", {
      method: "POST",
      headers: {
        [INPUT_HEADER]: JSON.stringify({ cardId, path: "_kitshn/sdk.js", contentType: "text/javascript" }),
        "content-length": "2",
      },
      body: "//",
    });
    expect(((await upload.json()) as OpBody).error?.code).toBe("invalid");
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
        signedIn: true,
        principalId: identity,
        leafId: leaves.ana,
        name: "Ana",
        kind: "identity",
        sets: [],
        level: "use",
        canView: true,
        canUse: true,
        canControl: false,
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
      sets: [crew],
      level: "use",
    });
    expect((await me(emails.carol)).body).toMatchObject({ signedIn: true, level: "view", canUse: false });
    expect(await me(null)).toEqual({
      status: 200,
      body: {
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
        { principalId: identity, name: "Ana", sockets: 1 },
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

const kernel = () => v3Env.KITSHN.getByName("kitshn");
const HOOK_TOKEN = { id: "st-hooks", clientId: "hooks.access", clientSecret: "hooks-secret" };
const MACHINE_CLIENT_ID = "vps-1.access";

/** The hook service token, as the reconciler would have made it. */
const hookToken = () =>
  runInDurableObject(kernel(), async (_, state) =>
    writeSecret(
      state.storage.sql,
      await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
      "site-hook-token",
      JSON.stringify(HOOK_TOKEN),
    ),
  );

/**
 * Every outbound fetch other than the Access certs goes to `answer`; the returned list records each request. A hook
 * reaches no real network.
 */
function targets(answer: (request: Request) => Response | Promise<Response>) {
  const spy = vi.mocked(globalThis.fetch);
  const certs = spy.getMockImplementation()!;
  const seen: Request[] = [];
  spy.mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://team.example.com/")) return certs(input, init);
    const request = new Request(input, init);
    seen.push(request.clone());
    return answer(request);
  });
  return seen;
}

/** A Compose app on the machine `vps-1` at `<id>.example.com`. */
const appCard = (id: string, hostname = `${id}.example.com`) =>
  runInDurableObject(kernel(), (_, state) =>
    putCard(state.storage.sql, {
      id,
      kind: "compose-app",
      placeId: "vps-1",
      roomId: PRIVATE_ROOM_ID,
      body: { hostname },
    }),
  );

async function vault(values: Record<string, string>) {
  const cardId = await made(
    "card.create",
    { kind: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, body: {} },
    "cardId",
  );
  for (const [key, value] of Object.entries(values)) await setSecret(cardId, key, value);
  return cardId;
}

const setSecret = async (cardId: string, key: string, value: string) =>
  expect((await op("stores.set", { cardId, key, value, preview: false })).ok).toBe(true);

const call = (host: string, hook: string, who: Who, body: unknown = {}, extra: Record<string, string> = {}) =>
  write(host, `/_kitshn/hook/${hook}`, who, "POST", body, extra);

const toApp = (cardId: string, more: Record<string, unknown> = {}) => ({
  target: { kind: "card", cardId, path: "/api/hooks/in" },
  ...more,
});

describe("an Active Site hook", () => {
  it("delivers a sync hook to a card at its current address with the hook token, and writes nothing", async () => {
    await hookToken();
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
    expect(sent?.headers.get("cf-access-client-id")).toBe(HOOK_TOKEN.clientId);
    expect(sent?.headers.get("cf-access-client-secret")).toBe(HOOK_TOKEN.clientSecret);
    expect(await sent?.json()).toMatchObject({
      actor: { principalId: identity, name: "Ana", kind: "identity", sets: [] },
      cardId,
      hook: "submit",
      payload: { summary: "done" },
    });
    // The card moved: the next call goes to its new address, read from the map.
    await appCard("app-sync", "app-moved.example.com");
    await call(host, "submit", emails.ana);
    expect(seen[1]?.url).toBe("https://app-moved.example.com/api/hooks/in");
    // A sync hook on a site where everyone cannot use it creates no SiteDO.
    expect(await siteObjectExists(cardId)).toBe(false);
  });

  it("guards a hook call: unknown hook, method, CSRF, sign-in, level, hop loop, body cap and Pause", async () => {
    await appCard("app-guard");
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
    await runInDurableObject(kernel(), (_, state) => putMeta(state.storage.sql, PAUSE_MODE_KEY, "pause"));
    try {
      expect((await call(host, "submit", emails.ana)).status).toBe(503);
    } finally {
      await runInDurableObject(kernel(), (_, state) => putMeta(state.storage.sql, PAUSE_MODE_KEY, "off"));
    }
    expect(seen).toHaveLength(0);
    expect((await call(host, "submit", emails.ana, { ok: 1 }, { "x-kitshn-hop": "2" })).status).toBe(200);
    expect(seen[0]?.headers.get("x-kitshn-hop")).toBe("3");
  });

  it("sends an external hook raw to the URL of its secret store, and refuses unsafe URLs and redirects", async () => {
    let answer = () => new Response("ok");
    const seen = targets(() => answer());
    const store = await vault({ HOOK_URL: "https://hooks.example.org/in" });
    const { host, emails } = await board("hook-external", {
      hooks: {
        notify: {
          target: { kind: "external", urlStore: { storeId: store, key: "HOOK_URL" } },
          envelope: "raw",
        },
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
      const refused = await json(await call(host, "notify", emails.ana));
      expect([refused.status, (refused.body["error"] as { code: string }).code], url).toEqual([
        400,
        "unsafe",
      ]);
    }
    expect(seen).toHaveLength(1);
    await setSecret(store, "HOOK_URL", "https://hooks.example.org/in");
    answer = () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    const redirected = await json(await call(host, "notify", emails.ana));
    expect(redirected).toMatchObject({ status: 502, body: { status: "failed", upstreamStatus: 302 } });
    expect(seen).toHaveLength(2);
  });

  it("queues a call, streams it live, flushes it when the machine reconnects, retries by alarm and replays", async () => {
    await hookToken();
    await appCard("app-queue");
    let up = false;
    const seen = targets(() => (up ? new Response("ok") : new Response("down", { status: 503 })));
    const { host, cardId, emails } = await board("hook-queue", {
      live: true,
      hooks: {
        submit: toApp("app-queue", { delivery: "queue", maxAttempts: 5 }),
        once: toApp("app-queue", { delivery: "queue", maxAttempts: 1 }),
      } as never,
    });
    const site = v3Env.SITE_DO!.getByName(cardId);
    const { socket, messages } = await openLive(host, emails.ana);
    const statusOf = (id: string) =>
      messages
        .filter((message) => message["type"] === "hook")
        .map((message) => message["delivery"] as { id: string; status: string })
        .filter((delivery) => delivery.id === id)
        .map((delivery) => delivery.status);
    const queue = async (hook: string) => {
      const answer = await json(await call(host, hook, emails.ana, { n: 1 }));
      expect(answer).toMatchObject({ status: 202, body: { status: "queued" } });
      const id = String(answer.body["deliveryId"]);
      await runDurableObjectAlarm(site);
      return id;
    };

    // The target is down: the first attempt fails, and the call waits for its retry.
    const first = await queue("submit");
    await until(() => statusOf(first).includes("retrying"), "retrying");
    expect(statusOf(first)[0]).toBe("queued");
    const listed = await op("site.deliveries", { cardId, hook: "submit" });
    expect(listed.data?.["deliveries"]).toMatchObject([
      {
        id: first,
        status: "retrying",
        attempts: 1,
        lastStatus: 503,
        targetCard: "app-queue",
        targetPlace: "vps-1",
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain(HOOK_TOKEN.clientSecret);

    // The machine of the target connects again: the call goes now, long before its retry is due.
    up = true;
    const key = await newMachineKey();
    await runInDurableObject(kernel(), async (_, state) => {
      const place = getCard(state.storage.sql, "vps-1")!;
      putCard(state.storage.sql, {
        ...place,
        body: {
          name: "vps-1",
          machine: {
            clientId: MACHINE_CLIENT_ID,
            key: { kind: "public", publicKey: key.x, fingerprint: await fingerprintOf(key.x) },
          },
        },
      });
    });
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
      }),
    );
    const signature = await signText(key, connectText("kit.example.com", "vps-1", await challenge));
    machine.send(JSON.stringify({ type: "answer", signature, protocol: V3_PROTOCOL }));
    await until(() => statusOf(first).includes("delivered"), "delivered on reconnect");
    expect(seen.at(-1)?.headers.get("cf-access-client-id")).toBe(HOOK_TOKEN.clientId);
    machine.close();

    // A retry that comes due goes by alarm.
    up = false;
    const second = await queue("submit");
    await until(() => statusOf(second).includes("retrying"), "second retrying");
    up = true;
    await runInDurableObject(site, (_, state) =>
      state.storage.sql.exec("UPDATE hook_deliveries SET next_retry_at = 0 WHERE id = ?", second),
    );
    await runDurableObjectAlarm(site);
    await until(() => statusOf(second).includes("delivered"), "delivered by alarm");

    // One attempt only: it fails, and Replay sends it again.
    up = false;
    const third = await queue("once");
    await until(() => statusOf(third).includes("failed"), "failed");
    expect((await op("site.replay", { cardId, deliveryId: first })).ok).toBe(true);
    up = true;
    const replayed = await op("site.replay", { cardId, deliveryId: third });
    expect(replayed.data).toMatchObject({ id: third, status: "queued", attempts: 0 });
    await runDurableObjectAlarm(site);
    await until(() => statusOf(third).includes("delivered"), "replayed");
    expect((await op("site.replay", { cardId, deliveryId: "nope" })).error?.code).toBe("not-found");
    const delivered = (await op("site.deliveries", { cardId, status: "delivered" })).data;
    expect(delivered?.["deliveries"]).toHaveLength(3);
    socket.close();
  });

  it("rate-limits by default only where everyone uses the site, and takes a limit of its own or none", async () => {
    await appCard("app-rate");
    targets(() => new Response("ok"));
    const open = await board("hook-open", {
      hooks: { submit: toApp("app-rate"), free: toApp("app-rate", { rateLimit: false }) } as never,
    });
    await wire(open.cardId, "everyone", "use");
    const anonymous = (hook: string, ip: string) =>
      call(open.host, hook, null, {}, { "cf-connecting-ip": ip });
    for (let i = 0; i < 30; i++) expect((await anonymous("submit", "203.0.113.1")).status).toBe(200);
    const limited = await anonymous("submit", "203.0.113.1");
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "60"]);
    expect((await anonymous("submit", "203.0.113.2")).status).toBe(200);
    for (let i = 0; i < 35; i++) expect((await anonymous("free", "203.0.113.1")).status).toBe(200);

    const own = await board("hook-own", {
      hooks: { submit: toApp("app-rate", { rateLimit: { max: 2, windowSec: 60 } }) } as never,
    });
    expect([
      (await call(own.host, "submit", own.emails.ana)).status,
      (await call(own.host, "submit", own.emails.ana)).status,
    ]).toEqual([200, 200]);
    expect((await call(own.host, "submit", own.emails.ana)).status).toBe(429);
    // The other leaf of the same identity shares the limit; another person has their own.
    expect((await call(own.host, "submit", own.emails.anaPhone)).status).toBe(429);
    expect((await call(own.host, "submit", own.emails.bob)).status).toBe(200);

    const closed = await board("hook-closed", { hooks: { submit: toApp("app-rate") } as never });
    for (let i = 0; i < 3; i++)
      expect((await call(closed.host, "submit", closed.emails.ana)).status).toBe(200);
    expect(await siteObjectExists(closed.cardId)).toBe(false);
  });

  it("verifies a Turnstile token server-side and strips it before delivery", async () => {
    await appCard("app-turnstile");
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
          x: { target: { kind: "external", urlStore: { storeId: "groceries", key: "URL" } } },
        })
      ).error?.code,
    ).toBe("invalid");
    expect((await configure({ x: { ...toApp("app-config"), grantedBy: "someone-else" } })).ok).toBe(true);
    const stored = await runInDurableObject(kernel(), (_, state) => getCard(state.storage.sql, cardId));
    expect(stored?.body).toMatchObject({ active: { hooks: { x: { grantedBy: "owner" } } } });
  });
});
