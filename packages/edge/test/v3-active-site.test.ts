import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it } from "vitest";
import { putMeta } from "../src/v3/db/store.ts";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { personalScope, type ActiveConfig } from "../src/v3/shared/active-site.ts";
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
