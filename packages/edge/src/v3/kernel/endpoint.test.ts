import type { MemberId, PauseMode } from "@kitshn/core/client";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { PluginError, type VerifiedIdentity } from "../plugins/contract.ts";
import {
  EndpointConfigSchema,
  endpointPlugin,
  endpointSlug,
  normalizeBaseUrl,
  type EndpointConfig,
} from "../plugins/endpoint.ts";
import { callPlugin, cardsOf } from "../plugins/testkit.ts";
import { T0, wire, world } from "../reconcile/testkit.ts";
import { opButtonOpProblem, type SecretRef } from "../shared/active-site.ts";
import {
  proxyEndpoint,
  resolveEndpoint,
  upstreamHeaders,
  upstreamUrl,
  type EndpointTarget,
} from "./endpoint.ts";

const decode = Schema.decodeUnknownExit(EndpointConfigSchema);
const valid = (config: unknown) => decode(config)._tag === "Success";

describe("an endpoint config", () => {
  it("keeps an https base URL without its trailing slash", () => {
    expect(normalizeBaseUrl("https://API.anthropic.com/")).toEqual({ url: "https://api.anthropic.com" });
    expect(normalizeBaseUrl("https://api.example.com/v1//")).toEqual({ url: "https://api.example.com/v1" });
  });

  it.each([
    "http://api.example.com",
    "https://127.0.0.1",
    "https://[::1]",
    "https://2130706433",
    "https://localhost",
    "https://metadata.google.internal",
    "https://printer.local",
    "https://user:pass@api.example.com",
    "https://api.example.com:8443",
    "https://api.example.com/v1?key=1",
    "https://api.example.com/#x",
    "ftp://api.example.com",
    "no url",
  ])("refuses the base URL %s", (baseUrl) => {
    expect(normalizeBaseUrl(baseUrl)).toHaveProperty("problem");
    expect(valid({ baseUrl })).toBe(false);
  });

  it("refuses a base URL on a host or managed zone of kitshn", () => {
    expect(normalizeBaseUrl("https://kit.example.com/x", ["kit.example.com"])).toHaveProperty("problem");
    expect(normalizeBaseUrl("https://private.example.com/x", [], ["example.com"])).toHaveProperty("problem");
    expect(normalizeBaseUrl("https://example.com/x", [], ["example.com"])).toHaveProperty("problem");
  });

  it("takes a secret-store key and fixed headers that are no secret", () => {
    expect(
      valid({
        baseUrl: "https://api.anthropic.com",
        auth: { storeId: "vault", key: "ANTHROPIC_API_KEY", header: "x-api-key" },
        headers: { "anthropic-version": "2023-06-01" },
        methods: ["POST"],
      }),
    ).toBe(true);
  });

  it.each([
    ["a line break in a value", { headers: { "x-a": "1\r\nhost: evil" } }],
    ["a host header", { headers: { Host: "evil.com" } }],
    ["a cookie header", { headers: { cookie: "a=1" } }],
    ["a Cloudflare header", { headers: { "CF-Access-Client-Id": "x" } }],
    ["a kitshn header", { headers: { "x-kitshn-hop": "0" } }],
    ["a forwarded header", { headers: { "x-forwarded-for": "1.2.3.4" } }],
    ["an authorization header", { headers: { authorization: "Bearer key" } }],
    ["a header name with a space", { headers: { "x a": "1" } }],
    ["two headers of one name", { headers: { "X-A": "1", "x-a": "2" } }],
    ["too many headers", { headers: Object.fromEntries([...Array(17).keys()].map((i) => [`x-h${i}`, "1"])) }],
    ["a forbidden key header", { auth: { storeId: "vault", key: "K", header: "transfer-encoding" } }],
    [
      "a prefix with a line break",
      { auth: { storeId: "vault", key: "K", header: "x-api-key", prefix: "a\n" } },
    ],
    ["an unknown method", { methods: ["TRACE"] }],
    ["no method", { methods: [] }],
  ])("refuses %s", (_, more) => {
    expect(valid({ baseUrl: "https://api.example.com", ...more })).toBe(false);
  });

  it("names a unique mesh slug after the card name and short card id", () => {
    expect(endpointSlug("card-7f3a1b", { name: "Anthropic API" })).toBe("anthropic-api-7f3a1b");
    expect(endpointSlug("ep1", { title: "  ¡Open--AI!  " })).toBe("open-ai-ep1");
    expect(endpointSlug("ep1", { name: "!!!" })).toBeNull();
    expect(endpointSlug("card-7f3a1b", { name: "x".repeat(80) })).toHaveLength(63);
    expect(endpointSlug("card-7f3a1b", { name: "x".repeat(80) })?.endsWith("-7f3a1b")).toBe(true);
    expect(opButtonOpProblem("endpoint.configure")).not.toBeNull();
    expect(opButtonOpProblem("stores.read")).not.toBeNull();
  });
});

describe("endpoint.configure", () => {
  const written: { cardId: string; endpoint: EndpointConfig; memberId: string }[] = [];
  const plugin = endpointPlugin({
    cards: cardsOf(
      { id: "api", kind: "endpoint", body: {} },
      { id: "vault", kind: "secret-store", body: {} },
      { id: "values", kind: "value-store", body: {} },
    ),
    reservedHosts: () => ["kit.example.com"],
    configure: async (cardId, endpoint, memberId) => {
      written.push({ cardId, endpoint, memberId });
      return "change-1";
    },
  });
  const configure = (cardId: string, endpoint: unknown) =>
    callPlugin(plugin, "endpoint.configure", { cardId, endpoint });

  it("stamps the caller as the grant, whatever the input says, and stores the normal base URL", async () => {
    await expect(
      configure("api", {
        baseUrl: "https://api.anthropic.com/",
        auth: { storeId: "vault", key: "KEY", header: "x-api-key" },
        grantedBy: "mallory",
      }),
    ).resolves.toEqual({ changeId: "change-1" });
    expect(written.at(-1)).toEqual({
      cardId: "api",
      memberId: "caller",
      endpoint: {
        baseUrl: "https://api.anthropic.com",
        auth: { storeId: "vault", key: "KEY", header: "x-api-key" },
        grantedBy: "caller",
      },
    });
  });

  it("refuses a store that is no secret-store, a card that is no endpoint, and a host of kitshn", async () => {
    const auth = { storeId: "values", key: "KEY", header: "x-api-key" };
    await expect(configure("api", { baseUrl: "https://api.example.com", auth })).rejects.toThrow(PluginError);
    await expect(configure("vault", { baseUrl: "https://api.example.com" })).rejects.toThrow(
      "not a endpoint",
    );
    await expect(configure("api", { baseUrl: "https://kit.example.com" })).rejects.toThrow(PluginError);
  });
});

const SECRET = "sk-real-key";

function deps(
  more: {
    wires?: ReturnType<typeof wire>[];
    pauseMode?: PauseMode;
    config?: unknown;
    failRead?: boolean;
  } = {},
) {
  const reads: { memberId: string; ref: SecretRef }[] = [];
  const config = more.config ?? {
    baseUrl: "https://api.anthropic.com",
    auth: { storeId: "vault", key: "KEY", header: "x-api-key" },
    headers: { "anthropic-version": "2023-06-01" },
    methods: ["POST"],
    grantedBy: "alice",
  };
  const graph = world(
    more.wires ?? [
      wire("caller", { card: "api" }, "bob", { level: "use" }),
      wire("grant", { card: "vault" }, "alice", { level: "use" }),
    ],
    {
      cards: [
        { id: "api", kind: "endpoint", body: { endpoint: config } },
        { id: "vault", kind: "secret-store", body: {} },
      ],
    },
  );
  return {
    reads,
    deps: {
      graph,
      pauseMode: more.pauseMode ?? ("off" as PauseMode),
      now: T0,
      reservedHosts: ["kit.example.com"],
      readStore: async (memberId: MemberId, ref: SecretRef) => {
        reads.push({ memberId, ref });
        if (more.failRead === true) throw new PluginError("not-found", "no key");
        return SECRET;
      },
    },
  };
}

const resolve = (more: Parameters<typeof deps>[0] = {}, caller = "bob", method = "POST") =>
  resolveEndpoint(deps(more).deps, caller as MemberId, "api", method);

describe("resolveEndpoint", () => {
  it("reads the key as the Member who configured it and adds it after the fixed headers", async () => {
    const { deps: d, reads } = deps();
    expect(await resolveEndpoint(d, "bob" as MemberId, "api", "POST")).toEqual({
      ok: true,
      baseUrl: "https://api.anthropic.com",
      headers: [
        { name: "anthropic-version", value: "2023-06-01" },
        { name: "x-api-key", value: SECRET },
      ],
    });
    expect(reads).toEqual([{ memberId: "alice", ref: { storeId: "vault", key: "KEY" } }]);
  });

  it("takes a Wire that names endpoint.proxy", async () => {
    const wires = [
      wire("caller", { card: "api" }, "bob", { level: "use", ops: ["endpoint.proxy"] }),
      wire("grant", { card: "vault" }, "alice", { level: "use" }),
    ];
    expect((await resolve({ wires })).ok).toBe(true);
  });

  const refusal = async (target: Promise<EndpointTarget>) => {
    const answer = await target;
    return answer.ok ? null : [answer.status, answer.code];
  };

  it("refuses a caller with no Wire, a view Wire, an Ask or a passkey", async () => {
    expect(await refusal(resolve({}, "carol"))).toEqual([403, "refused"]);
    const only = (more: Parameters<typeof wire>[3]) => [
      wire("caller", { card: "api" }, "bob", more),
      wire("grant", { card: "vault" }, "alice", { level: "use" }),
    ];
    expect(await refusal(resolve({ wires: only({ level: "view" }) }))).toEqual([403, "refused"]);
    expect(await refusal(resolve({ wires: only({ level: "use", asks: "alice" }) }))).toEqual([
      403,
      "refused",
    ]);
    expect(await refusal(resolve({ wires: only({ level: "use", needsPasskey: true }) }))).toEqual([
      403,
      "passkey",
    ]);
  });

  it("stops when the configurer no longer uses the store, while paused, and for another method", async () => {
    const revoked = [wire("caller", { card: "api" }, "bob", { level: "use" })];
    const { deps: d, reads } = deps({ wires: revoked });
    expect(await refusal(resolveEndpoint(d, "bob" as MemberId, "api", "POST"))).toEqual([403, "refused"]);
    expect(reads).toEqual([]);
    expect(await refusal(resolve({ pauseMode: "pause" }))).toEqual([503, "paused"]);
    expect(await refusal(resolve({}, "bob", "GET"))).toEqual([405, "invalid"]);
    expect(await refusal(resolve({}, "bob", "OPTIONS"))).toEqual([405, "invalid"]);
    expect(await refusal(resolve({ failRead: true }))).toEqual([502, "store"]);
    expect(await refusal(resolve({ config: { baseUrl: "https://kit.example.com" } }))).toEqual([
      502,
      "unsafe",
    ]);
  });

  it("refuses an endpoint with no config, hides missing/unwired cards as 403, and 404s wired non-endpoints", async () => {
    const { deps: d } = deps({
      config: "broken",
      wires: [
        wire("caller", { card: "api" }, "bob", { level: "use" }),
        wire("vault-use", { card: "vault" }, "bob", { level: "use" }),
      ],
    });
    expect(await refusal(resolveEndpoint(d, "bob" as MemberId, "api", "POST"))).toEqual([409, "invalid"]);
    expect(await refusal(resolveEndpoint(d, "bob" as MemberId, "vault", "POST"))).toEqual([404, "not-found"]);
    expect(await refusal(resolveEndpoint(d, "carol" as MemberId, "vault", "POST"))).toEqual([403, "refused"]);
    expect(await refusal(resolveEndpoint(d, "carol" as MemberId, "missing", "POST"))).toEqual([
      403,
      "refused",
    ]);
  });
});

describe("the endpoint proxy", () => {
  it("keeps every upstream URL below the base URL", () => {
    expect(upstreamUrl("https://api.example.com/v1", "/messages", "?beta=1")?.href).toBe(
      "https://api.example.com/v1/messages?beta=1",
    );
    expect(upstreamUrl("https://api.example.com", "", "")?.href).toBe("https://api.example.com/");
    expect(upstreamUrl("https://api.example.com", "//evil.com/x", "")?.host).toBe("api.example.com");
    expect(upstreamUrl("https://api.example.com", "/@evil.com", "")?.host).toBe("api.example.com");
    expect(upstreamUrl("https://api.example.com/v1", "/../admin", "")).toBeNull();
    expect(upstreamUrl("https://api.example.com/v1", "/%2e%2e/admin", "")).toBeNull();
    expect(upstreamUrl("https://api.example.com/v1", "/..%2f..%2fadmin", "")).toBeNull();
    expect(upstreamUrl("https://api.example.com/v1", "/..%5cadmin", "")).toBeNull();
    expect(upstreamUrl("https://api.example.com/v1", "x", "")).toBeNull();
    expect(upstreamUrl("https://api.example.com/v1", "s", "")).toBeNull();
  });

  it("drops the caller's credentials and puts the injected headers last", () => {
    const headers = upstreamHeaders(
      new Headers({
        authorization: "Bearer dummy",
        "x-api-key": "dummy",
        cookie: "CF_Authorization=jwt",
        "cf-access-jwt-assertion": "jwt",
        "cf-connecting-ip": "1.2.3.4",
        "x-forwarded-for": "1.2.3.4",
        "x-kitshn-hop": "1",
        origin: "https://kit.example.com",
        connection: "keep-alive",
        "content-type": "application/json",
        accept: "text/event-stream",
      }),
      [{ name: "x-api-key", value: SECRET }],
    );
    expect(Object.fromEntries(headers)).toEqual({
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-api-key": SECRET,
    });
  });

  const identity: VerifiedIdentity = {
    verifier: "person",
    externalId: "bob@example.com",
    passkeyApp: false,
    preview: false,
  };
  const target: EndpointTarget = {
    ok: true,
    baseUrl: "https://api.example.com/v1",
    headers: [{ name: "authorization", value: `Bearer ${SECRET}` }],
  };

  function proxy(answer: Response, request: Request, signedIn = true) {
    const sent: Request[] = [];
    const response = proxyEndpoint(request, {
      verify: async () => (signedIn ? identity : null),
      resolve: async () => target,
      fetch: async (upstream) => {
        sent.push(upstream);
        return answer;
      },
    });
    return { sent, response };
  }

  it("streams the call upstream, follows no redirect and allowlists response headers on the admin host", async () => {
    const { sent, response } = proxy(
      new Response("moved", {
        status: 302,
        headers: {
          location: "https://evil.com/steal",
          "set-cookie": "a=1",
          "clear-site-data": '"cookies"',
          nel: '{"report_to":"evil"}',
          "report-to": '{"url":"https://evil.com"}',
          "reporting-endpoints": 'default="https://evil.com"',
          "www-authenticate": 'Basic realm="admin"',
          refresh: "0; url=https://evil.com",
          link: "<https://evil.com>; rel=preload",
          "service-worker-allowed": "/",
          "content-type": "text/html",
          "retry-after": "30",
          "x-request-id": "req-1",
          "anthropic-ratelimit-requests-remaining": "42",
        },
      }),
      new Request("https://kit.example.com/endpoint/api/chat?x=1", {
        method: "POST",
        headers: { authorization: "Bearer dummy" },
        body: "{}",
      }),
    );
    const answer = await response;
    expect(answer.status).toBe(302);
    for (const blocked of [
      "location",
      "set-cookie",
      "clear-site-data",
      "nel",
      "report-to",
      "reporting-endpoints",
      "www-authenticate",
      "refresh",
      "link",
      "service-worker-allowed",
    ])
      expect(answer.headers.get(blocked), blocked).toBeNull();
    expect([
      answer.headers.get("content-type"),
      answer.headers.get("retry-after"),
      answer.headers.get("x-request-id"),
      answer.headers.get("anthropic-ratelimit-requests-remaining"),
    ]).toEqual(["text/html", "30", "req-1", "42"]);
    expect(answer.headers.get("content-security-policy")).toContain("sandbox");
    expect(sent.map((each) => [each.url, each.redirect, each.headers.get("authorization")])).toEqual([
      ["https://api.example.com/v1/chat?x=1", "manual", `Bearer ${SECRET}`],
    ]);
    expect(await sent[0]!.text()).toBe("{}");
  });

  it("refuses a request from another site, with no login, or for no card", async () => {
    const statusOf = async (request: Request, signedIn = true) =>
      (await proxy(new Response("ok"), request, signedIn).response).status;
    const url = "https://kit.example.com/endpoint/api/x";
    expect(await statusOf(new Request(url, { headers: { origin: "https://evil.com" } }))).toBe(403);
    expect(await statusOf(new Request(url, { headers: { "sec-fetch-site": "cross-site" } }))).toBe(403);
    expect(await statusOf(new Request(url), false)).toBe(401);
    expect(await statusOf(new Request("https://kit.example.com/endpoint/a.b/x"))).toBe(404);
    expect(await statusOf(new Request(url, { headers: { origin: "https://kit.example.com" } }))).toBe(200);
  });
});
