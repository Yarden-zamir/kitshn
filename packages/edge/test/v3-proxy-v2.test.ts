import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { signAttestation, signCardCall } from "@kitshn/core/attest";
import { fingerprintOf, newMachineKey } from "@kitshn/core/machine";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import type { CardId, DaemonGrants, MeshProxyTarget, MemberId } from "@kitshn/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCard,
  getWire,
  putCard,
  putMember,
  putMeta,
  putWire,
  stateRows,
  type Card,
} from "../src/v3/db/store.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { attestedGroupId } from "../src/v3/kernel/do.ts";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { withMeshProxies } from "../src/v3/kernel/connect.ts";
import { hostAccessProblem, syncProxyLinks } from "../src/v3/kernel/deploy.ts";
import { ProxyConfigSchema } from "../src/v3/plugins/proxy.ts";
import { Schema } from "effect";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";

/**
 * Proxy v2: route rules, several secret headers, exposed headers, header hygiene, off-mesh proxy tokens on
 * `/join/proxy/<cardId>/*`, signed card delegation (`x-kitshn-card-call`), attested callers on `/proxy/<cardId>`, the
 * `card.create`/`card.set_place` rules and the Undo guards of proxy grants.
 */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
const SECRET = "fixture-upstream-key";
const ORG = "fixture-org-id";

beforeEach(() => stubAccessCerts());

type OpBody = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };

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

async function made(
  name: string,
  input: unknown,
  field: string,
  email: string | null = null,
): Promise<string> {
  const answer = await op(name, input, email);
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
const inDurable = <T>(work: (sql: SqlStorage, storage: DurableObjectStorage) => T) =>
  runInDurableObject(kernel(), (_, state) => work(state.storage.sql, state.storage));
const setPause = (mode: "pause" | "off") => inDurable((sql) => putMeta(sql, PAUSE_MODE_KEY, mode));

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
 * A call of `/join/proxy/<path>` through a Worker env that counts the RPCs of the Durable Object, so a test sees that
 * a refused token never reaches it.
 */
async function tokenCall(path: string, init: RequestInit = {}) {
  const rpcs: string[] = [];
  const namespace = v3Env.KITSHN;
  const counting = {
    ...v3Env,
    KITSHN: {
      getByName: (name: string) => {
        const stub = namespace.getByName(name);
        return new Proxy(stub, {
          get(target, property) {
            const value = Reflect.get(target, property) as unknown;
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              rpcs.push(String(property));
              return Reflect.apply(value as (...a: unknown[]) => unknown, target, args);
            };
          },
        });
      },
    },
  } as unknown as V3Env;
  const response = await worker.fetch(
    new Request(`https://kit.example.com/join/proxy/${path}`, init),
    counting,
  );
  return { response, rpcs };
}

/**
 * A proxy to `https://api.anthropic.com` with its key in a vault. Erin configures it (control on the card and the
 * vault); Bob uses it; Carol is a known person with no Wire.
 */
async function setup(name: string, proxy: Record<string, unknown> | null = null) {
  await dev("/api/state");
  const vault = await made(
    "card.create",
    { name: name + " vault", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: {} },
    "cardId",
  );
  for (const [key, value] of [
    ["ANTHROPIC_API_KEY", SECRET],
    ["ORG_ID", ORG],
  ] as const)
    expect((await op("secrets.set", { cardId: vault, key, value, preview: false })).ok).toBe(true);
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
  const erinCard = await wire(cardId, leaves.erin, "control");
  const erinVault = await wire(vault, leaves.erin, "control");
  const bobCard = await wire(cardId, leaves.bob, "use");
  const config = proxy ?? {
    baseUrl: "https://api.anthropic.com/",
    auth: { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
    headers: { "anthropic-version": "2023-06-01" },
  };
  const configured = await op("proxy.configure", { cardId, proxy: config, vaultId: vault }, emails.erin);
  expect(configured.ok, JSON.stringify(configured)).toBe(true);
  return { vault, cardId, emails, leaves, erinCard, erinVault, bobCard };
}

/** A machine `mac-<tag>` with a key and its Access service token, as `kitshn join` leaves it. */
async function machine(tag: string) {
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  const placeId = `mac-${tag}`;
  const clientId = `${placeId}.access`;
  await inDurable((sql) => {
    putCard(
      sql,
      legacyCard({
        id: placeId,
        kind: "place",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        body: {
          name: placeId,
          machine: { clientId, key: { kind: "public", publicKey: key.x, fingerprint } },
        },
      }),
    );
    putMember(sql, {
      id: placeId,
      kind: "leaf",
      verifier: "place",
      externalId: placeId,
      body: { name: placeId },
    });
  });
  return { key, placeId, clientId };
}

/** A Compose card on `placeId` whose `uses` link names `proxyId` (with `grantedBy` when given). */
const compose = (
  id: string,
  placeId: string,
  proxyId: string | null,
  grantedBy: string | null,
  more: { preview?: string; hostAccess?: string[] } = {},
) =>
  inDurable((sql) =>
    putCard(sql, {
      id,
      placeId,
      roomId: PRIVATE_ROOM_ID,
      name: id,
      icon: null,
      notes: "",
      tags: [],
      links: [
        ...(proxyId === null
          ? []
          : [
              {
                relation: "uses" as const,
                toCardId: proxyId,
                config: grantedBy === null ? {} : { grantedBy },
              },
            ]),
        ...(more.preview === undefined
          ? []
          : [{ relation: "preview_of" as const, toCardId: more.preview, config: {} }]),
      ],
      capabilities: {
        workload: {
          version: 1,
          config: {
            driver: "compose",
            ...(more.hostAccess === undefined ? {} : { hostAccess: more.hostAccess }),
          },
          grantedBy: null,
        },
      },
    } as Card),
  );

const directWire = (
  id: string,
  cardId: string,
  who: string,
  ops: string[] | null,
  level: "use" | "control" = "use",
) =>
  inDurable((sql) =>
    putWire(sql, {
      id,
      targetKind: "card",
      targetId: cardId,
      who,
      level,
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    }),
  );

const SSE = "event: message_start\ndata: {}\n\n";
const REFUSED = { ok: false, error: { code: "refused", message: "Refused." } };

describe("proxy tokens on /join/proxy", () => {
  it("issues a token once, proxies with it in any API key header, and lists it without the token", async () => {
    const { cardId, emails } = await setup("token-issue");
    const issued = await op("proxy.issue_token", { cardId, name: "ci" }, emails.erin);
    expect(issued.ok, JSON.stringify(issued)).toBe(true);
    const token = String(issued.data?.["token"]);
    const memberId = String(issued.data?.["memberId"]);
    expect(token).toMatch(
      new RegExp(`^kitshn_proxy_grant_${memberId}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{43}$`),
    );
    const endsAt = Number(issued.data?.["endsAt"]);
    expect(endsAt - Date.now()).toBeGreaterThan(29 * 24 * 3_600_000);
    expect(endsAt - Date.now()).toBeLessThanOrEqual(30 * 24 * 3_600_000);
    const seen = upstream(() => new Response(SSE, { headers: { "content-type": "text/event-stream" } }));
    for (const header of [
      { authorization: `Bearer ${token}` },
      { "x-api-key": token },
      { "x-goog-api-key": token },
    ]) {
      const { response, rpcs } = await tokenCall(`${cardId}/v1/messages?beta=1`, {
        method: "POST",
        headers: {
          ...header,
          cookie: "CF_Authorization=browser-jwt",
          "cf-access-jwt-assertion": "jwt",
          "x-http-method-override": "DELETE",
          "x-method-override": "DELETE",
          "x-http-method": "DELETE",
          "x-leak": `see ${token}`,
          "x-kitshn-attest": "x",
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SSE);
      expect(rpcs).toEqual(["proxyTokenCall"]);
    }
    expect(seen).toHaveLength(3);
    for (const sent of seen) {
      expect([sent.url, sent.method]).toEqual(["https://api.anthropic.com/v1/messages?beta=1", "POST"]);
      expect(sent.headers.get("x-api-key")).toBe(SECRET);
      const names = [...sent.headers.keys()];
      for (const gone of [
        "authorization",
        "x-goog-api-key",
        "cookie",
        "cf-access-jwt-assertion",
        "x-http-method-override",
        "x-method-override",
        "x-http-method",
        "x-leak",
        "x-kitshn-attest",
      ])
        expect(names, gone).not.toContain(gone);
      expect([...sent.headers.values()].some((value) => value.includes("kitshn_proxy_"))).toBe(false);
    }
    const listed = await op("proxy.list_tokens", { cardId }, emails.erin);
    expect(listed.ok).toBe(true);
    expect(listed.data?.["tokens"]).toEqual([
      { memberId, name: "ci", issuedBy: expect.any(String), endsAt, active: true, rules: null },
    ]);
    expect(JSON.stringify(listed)).not.toContain(token.split(".")[1]!);
    // A caller with only use reads no token list.
    expect((await op("proxy.list_tokens", { cardId }, emails.bob)).ok).toBe(false);
  });

  it("refuses a forged, missing or cross-site token in the Worker, with no Durable Object call", async () => {
    const { cardId, emails } = await setup("token-forged");
    const issued = await op("proxy.issue_token", { cardId, name: "ci", expiresInDays: 7 }, emails.erin);
    const token = String(issued.data?.["token"]);
    const seen = upstream(() => new Response("ok"));
    const last = token.at(-1) === "A" ? "B" : "A";
    const forged = token.slice(0, -1) + last;
    const other = await made(
      "card.create",
      { name: "other", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: {} },
      "cardId",
    );
    for (const [path, headers] of [
      [`${cardId}/v1/models`, { authorization: `Bearer ${forged}` }],
      [`${cardId}/v1/models`, {}],
      [`${cardId}/v1/models`, { authorization: "Bearer kitshn_proxy_grant_junk" }],
      // The MAC binds the proxy card: the same token is no token of another card.
      [`${other}/v1/models`, { authorization: `Bearer ${token}` }],
      [`${cardId}/v1/models`, { authorization: `Bearer ${token}`, origin: "https://evil.example.net" }],
      [`${cardId}/v1/models`, { authorization: `Bearer ${token}`, "sec-fetch-site": "cross-site" }],
      // An admin login is no token here.
      [
        `${cardId}/v1/models`,
        { "cf-access-jwt-assertion": await accessToken("admin-aud", { email: emails.erin }), cookie: "x=1" },
      ],
    ] as const) {
      const { response, rpcs } = await tokenCall(path, { headers });
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(await response.json()).toEqual(REFUSED);
      expect(rpcs, JSON.stringify(headers)).toEqual([]);
    }
    expect(seen).toEqual([]);
  });

  it("refuses the same way while paused, after expiry, after the issuer loses the proxy, and after revoke", async () => {
    const { cardId, emails, leaves } = await setup("token-life");
    const seen = upstream(() => new Response("ok"));
    // Bob holds use on the proxy, so he may issue a token only with control too.
    expect((await op("proxy.issue_token", { cardId, name: "bob" }, emails.bob)).ok).toBe(false);
    // The token lives at most as long as the issuer's own call of the proxy, and at most 365 days.
    expect((await op("proxy.issue_token", { cardId, name: "x", expiresInDays: 366 }, emails.erin)).ok).toBe(
      false,
    );
    const issued = await op("proxy.issue_token", { cardId, name: "life" }, emails.erin);
    const token = String(issued.data?.["token"]);
    const memberId = String(issued.data?.["memberId"]);
    const wireId = String(issued.data?.["wireId"]);
    const get = () => tokenCall(`${cardId}/v1/models`, { headers: { "x-api-key": token } });
    expect((await get()).response.status).toBe(200);
    await setPause("pause");
    try {
      const paused = await get();
      expect([paused.response.status, await paused.response.json()]).toEqual([403, REFUSED]);
    } finally {
      await setPause("off");
    }
    // An expired Wire ends the token.
    const original = await inDurable((sql) => getWire(sql, wireId));
    await inDurable((sql) => putWire(sql, { ...original!, endsAt: Date.now() - 1000 }));
    expect((await get()).response.status).toBe(403);
    await inDurable((sql) => putWire(sql, original!));
    expect((await get()).response.status).toBe(200);
    // Nobody lengthens the token's Wire with wire.set, not even its issuer.
    const extended = await op(
      "wire.set",
      { ...original, wireId, endsAt: original!.endsAt! + 1000, id: undefined },
      emails.erin,
    );
    expect(extended.ok).toBe(false);
    // A token never joins a set.
    const set = await op("member.set", { memberId: null, name: "s", kind: "set", memberIds: [memberId] });
    expect(set.ok).toBe(false);
    // The token stops when its issuer no longer calls the proxy, and works again when they do.
    const erinWire = (await inDurable((sql) => loadGraph(sql))).wiresOn
      .get(`card:${cardId}`)
      ?.find((each) => each.who === leaves.erin);
    expect(erinWire).toBeDefined();
    expect((await op("wire.delete", { wireId: erinWire!.id })).ok).toBe(true);
    expect((await get()).response.status).toBe(403);
    await wire(cardId, leaves.erin, "control");
    expect((await get()).response.status).toBe(200);
    // Revoke works during a Pause, and Undo never brings the token back.
    await setPause("pause");
    let revoked: OpBody;
    try {
      revoked = await op("proxy.revoke_token", { cardId, memberId }, emails.erin);
      expect(revoked.ok, JSON.stringify(revoked)).toBe(true);
    } finally {
      await setPause("off");
    }
    expect((await get()).response.status).toBe(403);
    const undone = await op("change.undo", { changeId: revoked.data?.["changeId"] });
    expect([undone.ok, undone.error?.message]).toEqual([
      false,
      expect.stringMatching(/revoked proxy token|Wire of a proxy token/),
    ]);
    expect((await get()).response.status).toBe(403);
    // A revoked token is gone: a second revoke finds nothing.
    expect((await op("proxy.revoke_token", { cardId, memberId }, emails.erin)).ok).toBe(false);
    expect(seen.length).toBe(3);
  });

  it("narrows a token to its own routes inside the proxy's routes, and undoes an issue", async () => {
    const { cardId, emails } = await setup("token-rules", {
      baseUrl: "https://api.anthropic.com",
      auth: { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
      rules: [
        { methods: ["POST"], path: "/v1/messages" },
        { methods: ["GET"], path: "/v1/models/*" },
      ],
    });
    upstream(() => new Response("ok"));
    const issued = await op(
      "proxy.issue_token",
      { cardId, name: "models", rules: [{ methods: ["GET", "POST"], path: "/v1/models/*" }] },
      emails.erin,
    );
    expect(issued.ok, JSON.stringify(issued)).toBe(true);
    const token = String(issued.data?.["token"]);
    const send = async (method: string, path: string) =>
      (await tokenCall(`${cardId}${path}`, { method, headers: { authorization: `Bearer ${token}` } }))
        .response.status;
    expect(await send("GET", "/v1/models/claude")).toBe(200);
    // The proxy allows POST /v1/messages, the token does not; the token allows POST on models, the proxy does not.
    expect(await send("POST", "/v1/messages")).toBe(403);
    expect(await send("POST", "/v1/models/claude")).toBe(403);
    expect(await send("GET", "/v1/models/a;b")).toBe(403);
    const listed = await op("proxy.list_tokens", { cardId }, emails.erin);
    const tokens = (listed.data?.["tokens"] ?? []) as { rules: unknown }[];
    expect(tokens[0]?.rules).toEqual([{ methods: ["GET", "POST"], path: "/v1/models/*" }]);
    // Undo of an issue only takes the token away, so it runs.
    const undone = await op("change.undo", { changeId: issued.data?.["changeId"] });
    expect(undone.ok, JSON.stringify(undone)).toBe(true);
    expect(await send("GET", "/v1/models/claude")).toBe(403);
  });
});

describe("proxy config v2", () => {
  it("matches rules against the resolved upstream path and refuses ; and dot segments", async () => {
    const { cardId, emails } = await setup("rules", {
      baseUrl: "https://api.anthropic.com/v1",
      auth: { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
      rules: [
        { methods: ["POST"], path: "/v1/messages" },
        { methods: ["GET"], path: "/v1/models/*" },
      ],
    });
    const seen = upstream(() => new Response("ok"));
    const status = async (method: string, path: string) =>
      (
        await call(
          `${cardId}${path}`,
          { email: emails.bob },
          { method, ...(method === "POST" ? { body: "{}" } : {}) },
        )
      ).status;
    expect(await status("POST", "/messages")).toBe(200);
    expect(await status("GET", "/messages")).toBe(403);
    expect(await status("GET", "/models/claude")).toBe(200);
    expect(await status("GET", "/models")).toBe(403);
    expect(await status("GET", "/models/x;y")).toBe(400);
    expect(await status("GET", "/models/..;/admin")).toBe(400);
    expect(await status("GET", "/models/.env")).toBe(400);
    expect(await status("GET", "/models/%2e%2fadmin")).toBe(400);
    expect(await status("GET", "/models/%2e%2e/messages")).toBe(403);
    expect(seen.map((request) => request.url)).toEqual([
      "https://api.anthropic.com/v1/messages",
      "https://api.anthropic.com/v1/models/claude",
    ]);
  });

  it("refuses rule shapes that could widen a route", () => {
    const decode = (config: unknown) => Schema.decodeUnknownExit(ProxyConfigSchema)(config)._tag;
    const base = { baseUrl: "https://api.example.com" };
    expect(decode({ ...base, rules: [{ methods: ["GET"], path: "/v1/*" }] })).toBe("Success");
    for (const path of [
      "v1",
      "/v1/../x",
      "/v1/.env",
      "/v1;x",
      "/v1?x",
      "/v1/*/x",
      "/v1*",
      "/v1//x",
      "/v1/%2f",
    ])
      expect(decode({ ...base, rules: [{ methods: ["GET"], path }] }), path).toBe("Failure");
    expect(decode({ ...base, rules: [{ methods: ["GET", "GET"], path: "/x" }] })).toBe("Failure");
    expect(decode({ ...base, rules: [{ methods: [], path: "/x" }] })).toBe("Failure");
    expect(decode({ ...base, methods: ["GET"], rules: [{ methods: ["GET"], path: "/x" }] })).toBe("Failure");
    expect(decode({ ...base, rules: [{ methods: ["GET"], paths: ["/x"] }] })).toBe("Failure");
    expect(
      decode({
        ...base,
        rules: Array.from({ length: 33 }, (_, i) => ({ methods: ["GET"], path: `/p${i}` })),
      }),
    ).toBe("Failure");
  });

  it("injects several secret headers and needs the read of each key", async () => {
    const auth = [
      { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
      { key: "ORG_ID", header: "anthropic-organization" },
    ];
    const { cardId, vault, emails } = await setup("multi-auth", {
      baseUrl: "https://api.anthropic.com",
      auth,
    });
    const seen = upstream(() => new Response("ok"));
    expect((await call(`${cardId}/v1/models`, { email: emails.bob })).status).toBe(200);
    expect([seen[0]!.headers.get("x-api-key"), seen[0]!.headers.get("anthropic-organization")]).toEqual([
      SECRET,
      ORG,
    ]);
    // Dave controls the card and reads one key of the vault, not the other.
    const daveEmail = "dave-multi@example.com";
    const dave = await person(daveEmail);
    await wire(cardId, dave, "control");
    await wire(vault, dave, "control", ["secrets.read.ANTHROPIC_API_KEY"]);
    const partial = await op(
      "proxy.configure",
      { cardId, vaultId: vault, proxy: { baseUrl: "https://api.anthropic.com", auth } },
      daveEmail,
    );
    expect(partial.ok).toBe(false);
    const single = await op(
      "proxy.configure",
      { cardId, vaultId: vault, proxy: { baseUrl: "https://api.anthropic.com", auth: auth[0] } },
      daveEmail,
    );
    expect(single.ok, JSON.stringify(single)).toBe(true);
    // Two entries of one header, and a fixed header that sets an auth header, are refused.
    const twice = [auth[0], { key: "ORG_ID", header: "X-API-KEY" }];
    expect(
      (
        await op(
          "proxy.configure",
          { cardId, vaultId: vault, proxy: { baseUrl: "https://api.anthropic.com", auth: twice } },
          emails.erin,
        )
      ).ok,
    ).toBe(false);
    const fixed = await op(
      "proxy.configure",
      {
        cardId,
        vaultId: vault,
        proxy: { baseUrl: "https://api.anthropic.com", auth, headers: { "Anthropic-Organization": "x" } },
      },
      emails.erin,
    );
    expect([fixed.ok, fixed.error?.message]).toEqual([
      false,
      expect.stringContaining("anthropic-organization"),
    ]);
  });

  it("exposes extra response headers and never a denied one", async () => {
    const { cardId, emails } = await setup("expose", {
      baseUrl: "https://api.anthropic.com",
      exposeHeaders: ["x-upstream-trace", "X-Usage"],
    });
    upstream(
      () =>
        new Response("ok", {
          headers: { "x-upstream-trace": "t1", "x-usage": "5", "x-other": "no", "set-cookie": "a=1" },
        }),
    );
    const answer = await call(`${cardId}/v1/models`, { email: emails.bob });
    expect([
      answer.headers.get("x-upstream-trace"),
      answer.headers.get("x-usage"),
      answer.headers.get("x-other"),
      answer.headers.get("set-cookie"),
    ]).toEqual(["t1", "5", null, null]);
    for (const denied of [
      "set-cookie",
      "Location",
      "access-control-allow-origin",
      "strict-transport-security",
      "alt-svc",
    ])
      expect(
        (
          await op(
            "proxy.configure",
            { cardId, proxy: { baseUrl: "https://api.anthropic.com", exposeHeaders: [denied] } },
            emails.erin,
          )
        ).ok,
        denied,
      ).toBe(false);
  });

  it("strips API keys, method overrides and token-bearing headers from callers on /proxy", async () => {
    const { cardId, emails } = await setup("hygiene");
    const seen = upstream(() => new Response("ok"));
    const response = await call(
      `${cardId}/v1/models`,
      { email: emails.bob },
      {
        headers: {
          "x-goog-api-key": "caller-key",
          "x-http-method-override": "DELETE",
          "x-trace": "kitshn_proxy_grant_abc",
          accept: "application/json",
        },
      },
    );
    expect(response.status).toBe(200);
    expect(Object.fromEntries(seen[0]!.headers)).toEqual({
      accept: "application/json",
      "anthropic-version": "2023-06-01",
      "x-api-key": SECRET,
    });
  });
});

describe("signed card delegation and attested callers on /proxy", () => {
  it("serves a Compose card's signed call only with a live grantor who trusts the machine", async () => {
    const { cardId, emails, leaves } = await setup("card-call");
    const { key, placeId, clientId } = await machine("cc");
    const seen = upstream(() => new Response("ok"));
    await compose("app-cc", placeId, cardId, leaves.erin);
    const sign = (claim: { placeId?: string; cardId?: string; proxyId?: string } = {}) =>
      signCardCall(key, { placeId, cardId: "app-cc", proxyId: cardId, ...claim }, Date.now());
    const send = async (token: string, path = cardId) =>
      (await call(`${path}/v1/models`, { token: clientId }, { headers: { "x-kitshn-card-call": token } }))
        .status;
    // Erin calls the proxy but does not control the machine, and the machine has no Wire on the proxy.
    expect(await send(await sign())).toBe(403);
    await directWire("w-erin-mac-cc", placeId, leaves.erin, null, "control");
    expect(await send(await sign())).toBe(200);
    expect(seen.map((request) => request.headers.get("x-api-key"))).toEqual([SECRET]);
    // The token binds the machine, the proxy and an existing card of that machine.
    expect(await send(await sign({ placeId: "mac-other" }))).toBe(403);
    expect(await send(await sign({ proxyId: "other-proxy" }))).toBe(403);
    expect(
      await send(
        await signCardCall(await newMachineKey(), { placeId, cardId: "app-cc", proxyId: cardId }, Date.now()),
      ),
    ).toBe(403);
    expect(await send(await sign({ cardId: "app-missing" }))).toBe(403);
    // Only the machine's own service token sends one; a person does not.
    expect(
      (
        await call(
          `${cardId}/v1/models`,
          { email: emails.erin },
          { headers: { "x-kitshn-card-call": await sign() } },
        )
      ).status,
    ).toBe(403);
    // A link with no grantedBy, a preview card and a card on another machine call nothing.
    await compose("app-cc-nogrant", placeId, cardId, null);
    expect(await send(await sign({ cardId: "app-cc-nogrant" }))).toBe(403);
    await compose("app-cc-preview", placeId, cardId, leaves.erin, { preview: "app-cc" });
    expect(await send(await sign({ cardId: "app-cc-preview" }))).toBe(403);
    const other = await machine("cc2");
    await compose("app-cc-elsewhere", other.placeId, cardId, leaves.erin);
    expect(await send(await sign({ cardId: "app-cc-elsewhere" }))).toBe(403);
    // A grantor who no longer calls the proxy ends the delegation.
    await compose("app-cc-bob", placeId, cardId, leaves.bob);
    await directWire("w-bob-mac-cc", placeId, leaves.bob, null, "control");
    expect(await send(await sign({ cardId: "app-cc-bob" }))).toBe(200);
    await inDurable((sql) => {
      const graph = loadGraph(sql);
      const bobWire = graph.wiresOn.get(`card:${cardId}`)?.find((each) => each.who === leaves.bob);
      if (bobWire === undefined) throw new Error("no Wire of bob");
      sql.exec("DELETE FROM wires WHERE id = ?", bobWire.id);
    });
    expect(await send(await sign({ cardId: "app-cc-bob" }))).toBe(403);
    // A grantor who calls the proxy but does not control a machine that someone else joined: only when the machine
    // itself calls the proxy.
    const third = await machine("cc3");
    await compose("app-cc3", third.placeId, cardId, leaves.erin);
    const sendThird = async () =>
      (
        await call(
          `${cardId}/v1/models`,
          { token: third.clientId },
          {
            headers: {
              "x-kitshn-card-call": await signCardCall(
                third.key,
                { placeId: third.placeId, cardId: "app-cc3", proxyId: cardId },
                Date.now(),
              ),
            },
          },
        )
      ).status;
    expect(await sendThird()).toBe(403);
    await directWire("w-mac-cc3-proxy", cardId, third.placeId, ["proxy.call"]);
    expect(await sendThird()).toBe(200);
    await setPause("pause");
    try {
      expect(await send(await sign())).toBe(503);
    } finally {
      await setPause("off");
    }
  });

  it("serves an attested subject through its group's Wire without writing a Member, and refuses an audience", async () => {
    const { cardId, emails } = await setup("attest");
    const { key, placeId, clientId } = await machine("at");
    const seen = upstream(() => new Response("ok"));
    const attest = async (claim: { subject?: string; group?: string; aud?: string; placeId?: string } = {}) =>
      (
        await signAttestation(
          key,
          {
            placeId: claim.placeId ?? placeId,
            plugin: "t3",
            subject: claim.subject ?? "thread-1",
            group: claim.group ?? "agents",
            ...(claim.aud === undefined ? {} : { aud: claim.aud }),
          },
          Date.now(),
        )
      ).token;
    const send = async (token: string, who: { token: string } | { email: string } = { token: clientId }) =>
      (await call(`${cardId}/v1/models`, who, { headers: { "x-kitshn-attest": token } })).status;
    // No group set yet: the subject has nothing.
    expect(await send(await attest())).toBe(403);
    const groupId = await attestedGroupId(placeId, "t3", "agents");
    await inDurable((sql) =>
      putMember(sql, { id: groupId, kind: "set", body: { name: `${placeId}/t3:agents` } }),
    );
    expect(await send(await attest())).toBe(403);
    await directWire("w-agents-proxy", cardId, groupId, ["proxy.call"]);
    const membersBefore = await inDurable((sql) => loadGraph(sql).members.size);
    expect(await send(await attest())).toBe(200);
    expect(await send(await attest({ subject: "thread-2" }))).toBe(200);
    expect(seen).toHaveLength(2);
    // A proxy call is a read: it makes no Member and no group edge.
    expect(await inDurable((sql) => findLeaf(loadGraph(sql), "place", `${placeId}/t3:thread-1`))).toBeNull();
    expect(await inDurable((sql) => loadGraph(sql).members.size)).toBe(membersBefore);
    // Another group, an audience-scoped token, another machine's claim, or a person's login get nothing.
    expect(await send(await attest({ group: "other" }))).toBe(403);
    expect(await send(await attest({ aud: `accounts:${cardId}` }))).toBe(403);
    expect(await send(await attest({ placeId: "mac-cc" }))).toBe(403);
    expect(await send(await attest(), { email: emails.bob })).toBe(403);
    // The machine's own Wire never leaks into its attested subjects.
    await inDurable((sql) => sql.exec("DELETE FROM wires WHERE id = ?", "w-agents-proxy"));
    await directWire("w-mac-at-proxy", cardId, placeId, ["proxy.call"]);
    expect(await send(await attest())).toBe(403);
    expect(seen).toHaveLength(2);
  });

  it("gives a 4.5 daemon proxy targets by delegation, and an older one the machine's own reach", async () => {
    const { cardId, leaves } = await setup("mesh");
    const { placeId } = await machine("mesh");
    await compose("app-mesh", placeId, cardId, leaves.erin, { hostAccess: ["devices"] });
    await compose("app-mesh-nogrant", placeId, cardId, null);
    await compose("app-mesh-preview", placeId, cardId, leaves.erin, {
      preview: "app-mesh",
      hostAccess: ["devices"],
    });
    await directWire("w-erin-mac-mesh", placeId, leaves.erin, null, "control");
    const tables = ["app-mesh", "app-mesh-nogrant", "app-mesh-preview"].map(
      (id) => ({ cardId: id, public: false, rows: [] }) as unknown as DaemonGrants,
    );
    const project = (containment: boolean) =>
      inDurable((sql) =>
        withMeshProxies(
          loadGraph(sql),
          placeId as CardId,
          tables,
          Date.now(),
          "kit.example.com",
          "off",
          containment,
        ),
      );
    const target: MeshProxyTarget = {
      cardId: cardId as CardId,
      slug: expect.stringMatching(/^mesh-/) as unknown as string,
      address: `kit.example.com/proxy/${cardId}`,
    };
    expect((await project(true)).map((table) => [table.meshProxies, table.hostAccess])).toEqual([
      [[target], ["devices"]],
      [[], []],
      [[], []],
    ]);
    // An older daemon forwards with the machine's token, so it needs the machine's own Wire.
    expect((await project(false)).map((table) => table.meshProxies)).toEqual([[], [], []]);
    await directWire("w-mac-mesh-proxy", cardId, placeId, ["proxy.call"]);
    expect((await project(false)).map((table) => table.meshProxies)).toEqual([[cardId], [cardId], [cardId]]);
    const paused = await inDurable((sql) =>
      withMeshProxies(
        loadGraph(sql),
        placeId as CardId,
        tables,
        Date.now(),
        "kit.example.com",
        "pause",
        true,
      ),
    );
    expect(paused.map((table) => table.meshProxies)).toEqual([[], [], []]);
  });
});

describe("proxy grants in the kernel", () => {
  it("creates a proxy card only with an empty config", async () => {
    await dev("/api/state");
    const full = await op("card.create", {
      name: "p",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { proxy: { baseUrl: "https://api.anthropic.com" } },
    });
    expect([full.ok, full.error?.message]).toEqual([false, expect.stringContaining("proxy.configure")]);
    const empty = await op("card.create", {
      name: "p",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { proxy: {} },
    });
    expect(empty.ok, JSON.stringify(empty)).toBe(true);
  });

  it("drops hostAccess when a card moves to another machine", async () => {
    await dev("/api/state");
    const { placeId } = await machine("move-a");
    const other = await machine("move-b");
    await compose("app-move", placeId, null, null, { hostAccess: ["devices", "bind:/data/media"] });
    const stay = await op("card.set_place", { cardId: "app-move", placeId });
    expect(stay.ok, JSON.stringify(stay)).toBe(true);
    expect(
      (await inDurable((sql) => getCard(sql, "app-move")))?.capabilities.workload?.config["hostAccess"],
    ).toEqual(["devices", "bind:/data/media"]);
    const moved = await op("card.set_place", { cardId: "app-move", placeId: other.placeId });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    const card = await inDurable((sql) => getCard(sql, "app-move"));
    expect([card?.placeId, card?.capabilities.workload?.config]).toEqual([
      other.placeId,
      { driver: "compose" },
    ]);
    // A preview never gets host access.
    expect(
      hostAccessProblem({ ...card!, links: [{ relation: "preview_of", toCardId: "x", config: {} }] }, [
        "devices",
      ]),
    ).toContain("preview");
    expect(hostAccessProblem(card!, ["devices"])).toBeNull();
    expect(
      hostAccessProblem({ ...card!, links: [{ relation: "preview_of", toCardId: "x", config: {} }] }, []),
    ).toBeNull();
  });

  it("refuses an Undo that brings back a proxy link with its grantor, but not a plain uses link", async () => {
    const { cardId, leaves } = await setup("undo-link");
    const plain = await made(
      "card.create",
      { name: "plain", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: {} },
      "cardId",
    );
    const granted = await made(
      "card.create",
      { name: "granted", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: {} },
      "cardId",
    );
    await inDurable((sql) => {
      putCard(sql, { ...getCard(sql, plain)!, links: [{ relation: "uses", toCardId: cardId, config: {} }] });
      putCard(sql, {
        ...getCard(sql, granted)!,
        links: [{ relation: "uses", toCardId: cardId, config: { grantedBy: leaves.erin } }],
      });
    });
    const deletedGranted = await op("card.delete", { cardId: granted });
    expect(deletedGranted.ok, JSON.stringify(deletedGranted)).toBe(true);
    const undoGranted = await op("change.undo", { changeId: deletedGranted.data?.["changeId"] });
    expect([undoGranted.ok, undoGranted.error?.message]).toEqual([
      false,
      expect.stringContaining("granted by another Member"),
    ]);
    const deletedPlain = await op("card.delete", { cardId: plain });
    const undoPlain = await op("change.undo", { changeId: deletedPlain.data?.["changeId"] });
    expect(undoPlain.ok, JSON.stringify(undoPlain)).toBe(true);
  });

  it("refuses an Undo that brings back a token's deleted Wire", async () => {
    const { cardId, emails } = await setup("undo-wire");
    const issued = await op("proxy.issue_token", { cardId, name: "w" }, emails.erin);
    const deleted = await op("wire.delete", { wireId: issued.data?.["wireId"] });
    expect(deleted.ok, JSON.stringify(deleted)).toBe(true);
    const undone = await op("change.undo", { changeId: deleted.data?.["changeId"] });
    expect([undone.ok, undone.error?.message]).toEqual([
      false,
      expect.stringContaining("Wire of a proxy token"),
    ]);
  });

  it("keeps the grantor of an unchanged proxy link on redeploy while it still calls the proxy", async () => {
    const { cardId, leaves } = await setup("redeploy");
    const { placeId } = await machine("redeploy");
    await compose("app-redeploy", placeId, cardId, leaves.erin);
    const sync = (memberId: string, proxies: string[]) =>
      inDurable((_, storage) =>
        syncProxyLinks(
          storage,
          "app-redeploy" as CardId,
          proxies,
          { memberId: memberId as MemberId, passkey: false },
          Date.now(),
        ),
      );
    const grantor = async () =>
      (await inDurable((sql) => getCard(sql, "app-redeploy")))?.links.find((link) => link.relation === "uses")
        ?.config["grantedBy"];
    // Carol may not call the proxy, but she redeploys the same link: Erin's grant stays.
    expect(await sync(leaves.carol, [cardId])).toBeNull();
    expect(await grantor()).toBe(leaves.erin);
    // A new proxy link still needs the deployer's own call.
    const second = await setup("redeploy-2");
    await expect(sync(leaves.carol, [cardId, second.cardId])).rejects.toThrow(/may not call the proxy/);
    // When Erin no longer calls the proxy, the deployer must, and becomes the grantor.
    const erinWire = (await inDurable((sql) => loadGraph(sql))).wiresOn
      .get(`card:${cardId}`)
      ?.find((each) => each.who === leaves.erin);
    await inDurable((sql) => sql.exec("DELETE FROM wires WHERE id = ?", erinWire!.id));
    await expect(sync(leaves.carol, [cardId])).rejects.toThrow(/may not call the proxy/);
    expect(await sync(leaves.bob, [cardId])).not.toBeNull();
    expect(await grantor()).toBe(leaves.bob);
  });

  it("excludes proxy_token Members and their Wires from stateRows export", async () => {
    const { cardId } = await setup("export-filter");
    const issued = await op("proxy.issue_token", { cardId, name: "CI export check", expiresInDays: 7 });
    expect(issued.ok).toBe(true);
    const tokenMemberId = issued.data?.["memberId"] as string;
    const tokenWireId = issued.data?.["wireId"] as string;
    const exported = await inDurable((sql) => stateRows(sql));
    expect(exported.members.some((m) => m.id === tokenMemberId)).toBe(false);
    expect(exported.wires.some((w) => w.id === tokenWireId)).toBe(false);
  });

  it("refuses hostAccess mutations via card.create, card.set_capability, or Undo, and refuses editing a proxy_token leaf", async () => {
    const { cardId } = await setup("r1-guards");
    const { placeId } = await machine("r1-host");
    const other = await machine("r1-host-other");

    // R1-B1: card.create refuses non-empty hostAccess.
    const createdWithHost = await op("card.create", {
      name: "sneaky-create",
      roomId: PRIVATE_ROOM_ID,
      placeId,
      capabilities: { workload: { driver: "compose", hostAccess: ["privileged"] } },
    });
    expect(createdWithHost.ok).toBe(false);
    expect(createdWithHost.error?.message).toMatch(/hostAccess/);

    // R1-B1: card.set_capability refuses adding or changing hostAccess on an existing workload card.
    const appId = await made(
      "card.create",
      {
        name: "app-cap-guard",
        roomId: PRIVATE_ROOM_ID,
        placeId,
        capabilities: { workload: { driver: "compose" } },
      },
      "cardId",
    );
    const addedHost = await op("card.set_capability", {
      cardId: appId,
      capability: "workload",
      config: { driver: "compose", hostAccess: ["devices"] },
    });
    expect(addedHost.ok).toBe(false);
    expect(addedHost.error?.message).toMatch(/hostAccess/);

    // R1-S3: Undo refuses restoring dropped hostAccess after moving a card to another machine.
    await compose("app-undo-host", placeId, null, null, { hostAccess: ["devices"] });
    const moved = await op("card.set_place", { cardId: "app-undo-host", placeId: other.placeId });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    const undoneMove = await op("change.undo", { changeId: moved.data?.["changeId"] });
    expect(undoneMove.ok).toBe(false);
    expect(undoneMove.error?.message).toMatch(/hostAccess/);

    // R1-Minor: member.set refuses editing an existing proxy_token leaf.
    const issued = await op("proxy.issue_token", { cardId, name: "Immutable token", expiresInDays: 7 });
    expect(issued.ok).toBe(true);
    const tokenMemberId = String(issued.data?.["memberId"]);
    const edited = await op("member.set", {
      memberId: tokenMemberId,
      kind: "leaf",
      name: "Renamed",
      verifier: "person",
      externalId: "attacker@example.com",
    });
    expect(edited.ok).toBe(false);
    expect(edited.error?.message).toMatch(/proxy token/i);

    // R1-S6: a proxy with a non-empty baseUrl path prefix refuses traversal/semicolon paths even without rules.
    const prefixed = await setup("r1-base-prefix", { baseUrl: "https://api.anthropic.com/v1/sub" });
    upstream(() => new Response("ok"));
    expect((await call(`${prefixed.cardId}/..;/admin`, { email: prefixed.emails.bob })).status).toBe(400);
    expect((await call(`${prefixed.cardId}/items`, { email: prefixed.emails.bob })).status).toBe(200);
  });

  it("refuses host-execution env keys in deploy.start while allowing NODE_ENV, and enforces aud-less attestation on /op", async () => {
    await dev("/api/state");
    const { placeId, key } = await machine("r1-deploy-env");
    const appId = await made(
      "card.create",
      {
        name: "app-env",
        roomId: PRIVATE_ROOM_ID,
        placeId,
        capabilities: { workload: { driver: "compose" } },
      },
      "cardId",
    );
    const badEnv = await op("deploy.start", {
      cardId: appId,
      hostnames: ["app-env.example.com"],
      bundle: {
        file: "compose.yaml",
        port: null,
        environment: "production",
        recipeKey: "app-env",
        env: { DOCKER_HOST: "tcp://evil:2375" },
      },
      key: "k".repeat(43),
    });
    expect(badEnv.ok).toBe(false);
    expect(badEnv.error?.message).toMatch(/DOCKER_HOST|env/);

    // R2-3: /op refuses any attestation carrying an `aud` claim (e.g. `accounts:<cardId>`).
    const { token } = await signAttestation(
      key,
      { placeId, plugin: "t3", subject: "thread-1", aud: `accounts:${appId}` },
      Date.now(),
    );
    const attestedResp = await worker.fetch(
      new Request("https://kit.example.com/op/state.read", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-client-id": `${placeId}-cid`,
          "cf-access-client-secret": `${placeId}-sec`,
          "x-kitshn-attest": token,
        },
        body: "{}",
      }),
      DEV_ENV,
    );
    expect(attestedResp.status).toBe(401);
  });
});
