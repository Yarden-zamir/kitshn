import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { putMeta } from "../src/v3/db/store.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";

/** `endpoint` cards: `endpoint.configure` and `/endpoint/<cardId>/<path>` through the production Worker. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
const SECRET = "sk-ant-real-key";

beforeEach(() => stubAccessCerts());

type OpBody = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };

/** A call of the localhost dev identity (owner@example.com), which seeds the demo map on its first request. */
const dev = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`http://localhost${path}`, init), DEV_ENV);

async function op(name: string, input: unknown, email: string | null = null): Promise<OpBody> {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  };
  const response =
    email === null
      ? await dev(`/op/${name}`, init)
      : await worker.fetch(
          new Request(`https://kit.example.com/op/${name}`, {
            ...init,
            headers: {
              ...init.headers,
              "cf-access-jwt-assertion": await accessToken("admin-aud", { email }),
            },
          }),
          v3Env,
        );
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

const wire = (cardId: string, who: string, level: "view" | "use" | "control", ops: string[] | null = null) =>
  made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      level,
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    },
    "wireId",
  );

const kernel = () => v3Env.KITSHN.getByName("kitshn");
const setPause = (mode: "pause" | "off") =>
  runInDurableObject(kernel(), (_, state) => putMeta(state.storage.sql, PAUSE_MODE_KEY, mode));

/** Every outbound fetch other than the Access certs goes to `answer`; the returned list records each request. */
function upstream(answer: (request: Request) => Response | Promise<Response>) {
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

/** A call of `/endpoint/<path>` on the admin host, as a person (`email`), a service token (`token`) or no one. */
async function call(
  path: string,
  who: { email: string } | { token: string } | null,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (who !== null)
    headers.set(
      "cf-access-jwt-assertion",
      await accessToken("admin-aud", "email" in who ? { email: who.email } : { common_name: who.token }),
    );
  return worker.fetch(new Request(`https://kit.example.com/endpoint/${path}`, { ...init, headers }), v3Env);
}

/**
 * An endpoint to `https://api.anthropic.com` with its key in a secret store. Erin configures it: she controls the
 * card and uses the store. Bob uses the endpoint; Carol is a known person with no Wire.
 */
async function setup(name: string) {
  await dev("/api/state");
  const vault = await made(
    "card.create",
    { kind: "secret-store", roomId: PRIVATE_ROOM_ID, placeId: null, body: {} },
    "cardId",
  );
  expect(
    (await op("secrets.set", { cardId: vault, key: "ANTHROPIC_API_KEY", value: SECRET, preview: false })).ok,
  ).toBe(true);
  const cardId = await made(
    "card.create",
    { kind: "endpoint", roomId: PRIVATE_ROOM_ID, placeId: null, body: { name } },
    "cardId",
  );
  const emails = {
    erin: `erin-${name}@example.com`,
    bob: `bob-${name}@example.com`,
    carol: `carol-${name}@example.com`,
  };
  const leaves = {
    erin: await person(emails.erin),
    bob: await person(emails.bob),
    carol: await person(emails.carol),
  };
  await wire(cardId, leaves.erin, "control");
  const erinVault = await wire(vault, leaves.erin, "use");
  await wire(cardId, leaves.bob, "use");
  const endpoint = {
    baseUrl: "https://api.anthropic.com/",
    auth: { storeId: vault, key: "ANTHROPIC_API_KEY", header: "x-api-key" },
    headers: { "anthropic-version": "2023-06-01" },
  };
  const configured = await op("endpoint.configure", { cardId, endpoint }, emails.erin);
  expect(configured.ok, JSON.stringify(configured)).toBe(true);
  return { vault, cardId, emails, leaves, erinVault, endpoint };
}

const SSE = "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n";

describe("an endpoint card", () => {
  it("is configured only by endpoint.configure, which stamps its caller as the grant", async () => {
    const { vault, cardId, emails, leaves, endpoint } = await setup("configure");
    const forged = { ...endpoint, grantedBy: leaves.carol };
    const create = await op("card.create", {
      kind: "endpoint",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      body: { endpoint: forged },
    });
    expect([create.ok, create.error?.code]).toEqual([false, "invalid"]);
    const set = await op("card.set_data", { cardId, data: { endpoint: forged } });
    expect([set.ok, set.error?.code]).toEqual([false, "invalid"]);
    // Bob uses the endpoint but not the store, so he cannot point it, or its key, anywhere.
    const bob = await op("endpoint.configure", { cardId, endpoint: forged }, emails.bob);
    expect(bob.ok).toBe(false);
    // Hosts inside kitshn's own zone (KITSHN_ZONE = example.com in tests) are refused.
    const sameZone = await op(
      "endpoint.configure",
      { cardId, endpoint: { baseUrl: "https://private-app.example.com" } },
      emails.erin,
    );
    expect([sameZone.ok, sameZone.error?.code]).toEqual([false, "invalid"]);
    // A Member with control on the card cannot use change.undo to restore an earlier endpoint config.
    const malloryEmail = "mallory-undo@example.com";
    const mallory = await person(malloryEmail);
    await wire(cardId, mallory, "control");
    const narrowed = await op(
      "endpoint.configure",
      { cardId, endpoint: { baseUrl: "https://api.openai.com" } },
      emails.erin,
    );
    expect(narrowed.ok, JSON.stringify(narrowed)).toBe(true);
    const undone = await op("change.undo", { changeId: narrowed.data?.["changeId"] }, malloryEmail);
    expect([undone.ok, undone.error?.code]).toEqual([false, "invalid"]);
    // Restore Erin's config to assert final stored body.
    expect((await op("endpoint.configure", { cardId, endpoint }, emails.erin)).ok).toBe(true);
    const card = await runInDurableObject(kernel(), (_, state) =>
      state.storage.sql.exec<{ body: string }>("SELECT body FROM cards WHERE id = ?", cardId).one(),
    );
    expect(JSON.parse(card.body)).toEqual({
      name: "configure",
      endpoint: { ...endpoint, baseUrl: "https://api.anthropic.com", grantedBy: leaves.erin },
    });
    expect(vault).not.toBe(cardId);
  });

  it("streams a call with the real key in place of the caller's dummy credentials", async () => {
    const { cardId, emails } = await setup("stream");
    const seen = upstream(
      () =>
        new Response(SSE, { headers: { "content-type": "text/event-stream", "set-cookie": "upstream=1" } }),
    );
    const response = await call(
      `${cardId}/v1/messages?beta=true`,
      { email: emails.bob },
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "dummy",
          authorization: "Bearer dummy",
          cookie: "CF_Authorization=browser-jwt; other=1",
          "x-kitshn-hop": "1",
        },
        body: JSON.stringify({ model: "claude", stream: true }),
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.text()).toBe(SSE);
    expect(seen).toHaveLength(1);
    const sent = seen[0]!;
    expect([sent.url, sent.method, sent.redirect]).toEqual([
      "https://api.anthropic.com/v1/messages?beta=true",
      "POST",
      "manual",
    ]);
    expect(sent.headers.get("x-api-key")).toBe(SECRET);
    expect(sent.headers.get("anthropic-version")).toBe("2023-06-01");
    const names = [...sent.headers.keys()];
    expect(names.filter((name) => name.startsWith("cf-") || name.startsWith("x-kitshn-"))).toEqual([]);
    expect([sent.headers.get("authorization"), sent.headers.get("cookie")]).toEqual([null, null]);
    expect(await sent.text()).toBe(JSON.stringify({ model: "claude", stream: true }));
  });

  it("refuses a caller with no Wire, no login, or another site, and answers 503 while paused", async () => {
    const { cardId, emails } = await setup("refuse");
    const seen = upstream(() => new Response("ok"));
    const post = { method: "POST", body: "{}" };
    expect((await call(`${cardId}/v1/messages`, { email: emails.carol }, post)).status).toBe(403);
    expect((await call(`${cardId}/v1/messages`, null, post)).status).toBe(401);
    expect((await call(`${cardId}/v1/messages`, { email: "stranger@example.com" }, post)).status).toBe(403);
    const crossSite = { ...post, headers: { origin: "https://evil.example.net" } };
    expect((await call(`${cardId}/v1/messages`, { email: emails.bob }, crossSite)).status).toBe(403);
    await setPause("pause");
    try {
      expect((await call(`${cardId}/v1/messages`, { email: emails.bob }, post)).status).toBe(503);
    } finally {
      await setPause("off");
    }
    expect(seen).toEqual([]);
    expect((await call(`${cardId}/v1/messages`, { email: emails.bob }, post)).status).toBe(200);
  });

  it("serves a token leaf whose Wire names endpoint.proxy", async () => {
    const { cardId } = await setup("token");
    const token = await made(
      "member.set",
      { memberId: null, name: "ci", kind: "leaf", verifier: "token", externalId: "ci-endpoint.access" },
      "memberId",
    );
    const seen = upstream(() => new Response("ok"));
    expect((await call(`${cardId}/v1/models`, { token: "ci-endpoint.access" })).status).toBe(403);
    await wire(cardId, token, "use", ["endpoint.proxy"]);
    expect((await call(`${cardId}/v1/models`, { token: "ci-endpoint.access" })).status).toBe(200);
    expect(seen.map((request) => request.headers.get("x-api-key"))).toEqual([SECRET]);
  });

  it("stops at once when the configurer loses the store", async () => {
    const { cardId, emails, erinVault } = await setup("revoke");
    const seen = upstream(() => new Response("ok"));
    expect((await call(`${cardId}/v1/models`, { email: emails.bob })).status).toBe(200);
    expect((await op("wire.delete", { wireId: erinVault })).ok).toBe(true);
    const response = await call(`${cardId}/v1/models`, { email: emails.bob });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(SECRET);
    expect(seen).toHaveLength(1);
  });

  it("never leaves the base URL and never follows a redirect", async () => {
    const { cardId, emails } = await setup("escape");
    const seen = upstream(
      () => new Response(null, { status: 302, headers: { location: "https://evil.example.net/steal" } }),
    );
    const bob = { email: emails.bob };
    const moved = await call(`${cardId}/v1/messages`, bob);
    expect([moved.status, moved.headers.get("location")]).toEqual([302, null]);
    expect((await call(`${cardId}/@evil.example.net/x`, bob)).status).toBe(302);
    // The URL parser drops `..` before the route sees it, so this names the card `other`, which is refused as 403.
    expect((await call(`${cardId}/v1/../../other/x`, bob)).status).toBe(403);
    // Encoded dots leave `/endpoint/` for `/other/x`: a 404, or the SPA page when a local build of the UI exists.
    // Either way the request never reaches the upstream, which answers 302 and records each call in `seen`.
    expect((await call(`${cardId}/%2e%2e/%2e%2e/other/x`, bob)).status).not.toBe(302);
    expect(seen.map((request) => request.url)).toEqual([
      "https://api.anthropic.com/v1/messages",
      "https://api.anthropic.com/@evil.example.net/x",
    ]);
  });
});
