import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCard, putMeta } from "../src/v3/db/store.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";

/** `proxy` cards: `proxy.configure` and `/proxy/<cardId>/<path>` through the production Worker. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
const SECRET = "fixture-upstream-key";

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
  const id = answer.data?.[field];
  if (typeof id !== "string") throw new Error(`${name} returned no ${field}`);
  return id;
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

/** A call of `/proxy/<path>` on the admin host, as a person (`email`), a service token (`token`) or no one. */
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
  return worker.fetch(new Request(`https://kit.example.com/proxy/${path}`, { ...init, headers }), v3Env);
}

/**
 * A proxy to `https://api.anthropic.com` with its key in a secret store. Erin configures it: she controls the
 * card and controls the store. Bob uses the proxy; Carol is a known person with no Wire.
 */
async function setup(name: string) {
  await dev("/api/state");
  const vault = await made(
    "card.create",
    { name: name + " vault", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: {} },
    "cardId",
  );
  expect(
    (await op("secrets.set", { cardId: vault, key: "ANTHROPIC_API_KEY", value: SECRET, preview: false })).ok,
  ).toBe(true);
  const cardId = await made(
    "card.create",
    { name, roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: {} },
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
  const erinVault = await wire(vault, leaves.erin, "control");
  await wire(cardId, leaves.bob, "use");
  const proxy = {
    baseUrl: "https://api.anthropic.com/",
    auth: { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
    headers: { "anthropic-version": "2023-06-01" },
  };
  const configured = await op("proxy.configure", { cardId, proxy, vaultId: vault }, emails.erin);
  expect(configured.ok, JSON.stringify(configured)).toBe(true);
  return { vault, cardId, emails, leaves, erinVault, proxy };
}

const SSE = "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n";

describe("a proxy card", () => {
  it("stores the grant and refuses Undo after switching to a keyless upstream", async () => {
    const { vault, cardId, emails, leaves, proxy } = await setup("configure");
    const stored = await runInDurableObject(kernel(), (_, state) => getCard(state.storage.sql, cardId));
    expect(stored?.capabilities.proxy).toMatchObject({
      config: { ...proxy, baseUrl: "https://api.anthropic.com" },
      grantedBy: leaves.erin,
    });
    expect(stored?.links).toEqual([{ relation: "uses", toCardId: vault, config: {} }]);
    const repeat = await op(
      "proxy.configure",
      {
        cardId,
        proxy: {
          ...proxy,
          auth: { header: "x-api-key", key: "ANTHROPIC_API_KEY" },
          baseUrl: "https://api.anthropic.com",
        },
        vaultId: vault,
      },
      emails.erin,
    );
    expect(repeat.data).toEqual({ changeId: "0" });
    // A Member with control on the card cannot use change.undo to restore an earlier proxy config.
    const malloryEmail = "mallory-undo@example.com";
    const mallory = await person(malloryEmail);
    await wire(cardId, mallory, "control");
    const narrowed = await op(
      "proxy.configure",
      { cardId, proxy: { baseUrl: "https://api.openai.com" } },
      emails.erin,
    );
    expect(narrowed.ok, JSON.stringify(narrowed)).toBe(true);
    const undone = await op("change.undo", { changeId: narrowed.data?.["changeId"] }, malloryEmail);
    expect([undone.ok, undone.error?.code]).toEqual([false, "invalid"]);
    expect(undone.error?.message).toContain("restores the proxy capability");
    const current = await runInDurableObject(kernel(), (_, state) => getCard(state.storage.sql, cardId));
    expect(current?.capabilities.proxy?.config).toEqual({ baseUrl: "https://api.openai.com" });
    expect(current?.links).toEqual([]);
  });

  it("streams a call and refuses the next one when the configurer loses vault access", async () => {
    const { cardId, emails, erinVault } = await setup("stream");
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
    expect((await op("wire.delete", { wireId: erinVault })).ok).toBe(true);
    const denied = await call(cardId + "/v1/models", { email: emails.bob });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(SECRET);
    expect(seen).toHaveLength(1);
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

  it("serves a token leaf whose Wire names proxy.call", async () => {
    const { cardId } = await setup("token");
    const token = await made(
      "member.set",
      { memberId: null, name: "ci", kind: "leaf", verifier: "token", externalId: "ci-proxy.access" },
      "memberId",
    );
    const seen = upstream(() => new Response("ok"));
    expect((await call(`${cardId}/v1/models`, { token: "ci-proxy.access" })).status).toBe(403);
    await wire(cardId, token, "use", ["proxy.call"]);
    expect((await call(`${cardId}/v1/models`, { token: "ci-proxy.access" })).status).toBe(200);
    expect(seen.map((request) => request.headers.get("x-api-key"))).toEqual([SECRET]);
  });
});
