import type { JsonObject, MemberId, PauseMode } from "@kitshn/core/client";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { PluginError, type VerifiedIdentity } from "../plugins/contract.ts";
import {
  ProxyConfigSchema,
  proxyPlugin,
  proxySlug,
  normalizeBaseUrl,
  type ProxyConfig,
} from "../plugins/proxy.ts";
import { callPlugin, cardsOf } from "../plugins/testkit.ts";
import { createRegistry } from "../plugins/registry.ts";
import { T0, wire, world } from "../reconcile/testkit.ts";
import { opButtonOpProblem, type SecretRef } from "@kitshn/core/active-site";
import { serveProxy, resolveProxy, upstreamHeaders, upstreamUrl, type ProxyTarget } from "./proxy.ts";

const decode = Schema.decodeUnknownExit(ProxyConfigSchema);
const valid = (config: unknown) => decode(config)._tag === "Success";

describe("a proxy config", () => {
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
        auth: { key: "ANTHROPIC_API_KEY", header: "x-api-key" },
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
    ["a forbidden key header", { auth: { key: "K", header: "transfer-encoding" } }],
    ["a prefix with a line break", { auth: { key: "K", header: "x-api-key", prefix: "a\n" } }],
    ["an unknown method", { methods: ["TRACE"] }],
    ["no method", { methods: [] }],
  ])("refuses %s", (_, more) => {
    expect(valid({ baseUrl: "https://api.example.com", ...more })).toBe(false);
  });

  it("names a unique mesh slug after the card name and short card id", () => {
    expect(proxySlug("card-7f3a1b", "Anthropic API")).toBe("anthropic-api-7f3a1b");
    expect(proxySlug("ep1", "  ¡Open--AI!  ")).toBe("open-ai-ep1");
    expect(proxySlug("ep1", "!!!")).toBeNull();
    expect(proxySlug("card-7f3a1b", "x".repeat(80))).toHaveLength(63);
    expect(proxySlug("card-7f3a1b", "x".repeat(80))?.endsWith("-7f3a1b")).toBe(true);
    // An op button never configures a proxy or reads a secret: their capabilities refuse site buttons.
    expect(opButtonOpProblem("proxy.configure")).not.toBeNull();
    expect(opButtonOpProblem("secrets.read")).not.toBeNull();
  });
});

describe("proxy.configure", () => {
  const written: { cardId: string; proxy: ProxyConfig; memberId: string; vaultId: string | null }[] = [];
  const plugin = proxyPlugin({
    cards: cardsOf(
      { id: "api", capabilities: { proxy: {} } },
      { id: "vault", capabilities: { values_meta: {} } },
    ),
    reservedHosts: () => ["kit.example.com"],
    configure: async (cardId, proxy, memberId, vaultId) => {
      written.push({ cardId, proxy, memberId, vaultId });
      return "change-1";
    },
  });
  const configure = (cardId: string, proxy: unknown, vaultId?: string) =>
    callPlugin(plugin, "proxy.configure", { cardId, proxy, ...(vaultId === undefined ? {} : { vaultId }) });

  it("stores the normal base URL with the caller as the grant, and a uses link to a shared vault", async () => {
    await expect(
      configure(
        "api",
        { baseUrl: "https://api.anthropic.com/", auth: { key: "KEY", header: "x-api-key" } },
        "vault",
      ),
    ).resolves.toEqual({ changeId: "change-1" });
    expect(written.at(-1)).toEqual({
      cardId: "api",
      memberId: "caller",
      vaultId: "vault",
      proxy: { baseUrl: "https://api.anthropic.com", auth: { key: "KEY", header: "x-api-key" } },
    });
    // With no vault, or itself as the vault, the proxy reads its own secret: no link.
    await configure(
      "api",
      { baseUrl: "https://api.anthropic.com", auth: { key: "KEY", header: "x-api-key" } },
      "api",
    );
    expect(written.at(-1)?.vaultId).toBeNull();
  });

  it("needs the read of the key on the vault, and refuses a missing vault and a host of kitshn", async () => {
    const registry = createRegistry([plugin]);
    const call = {
      cardId: "api",
      proxy: { baseUrl: "https://a.example.com", auth: { key: "KEY", header: "x-api-key" } },
    };
    expect(registry.prepare("proxy.configure", { ...call, vaultId: "vault" }).requirements).toEqual([
      { targetKind: "card", targetId: "api", level: "control", op: "proxy.configure" },
      { targetKind: "card", targetId: "vault", level: "control", op: "secrets.read.KEY" },
    ]);
    expect(registry.prepare("proxy.configure", call).requirements.at(-1)).toEqual({
      targetKind: "card",
      targetId: "api",
      level: "control",
      op: "secrets.read.KEY",
    });
    await expect(configure("api", { baseUrl: "https://api.example.com" }, "nope")).rejects.toThrow(
      PluginError,
    );
    await expect(configure("api", { baseUrl: "https://kit.example.com" })).rejects.toThrow(PluginError);
  });
});

const SECRET = "sk-real-key";

function deps(
  more: {
    wires?: ReturnType<typeof wire>[];
    pauseMode?: PauseMode;
    config?: JsonObject;
    failRead?: boolean;
  } = {},
) {
  const reads: { memberId: string; ref: SecretRef }[] = [];
  const config = more.config ?? {
    baseUrl: "https://api.anthropic.com",
    auth: { key: "KEY", header: "x-api-key" },
    headers: { "anthropic-version": "2023-06-01" },
    methods: ["POST"],
  };
  // alice configured the proxy, which reads the key of the vault.
  const graph = world(
    more.wires ?? [
      wire("caller", { card: "api" }, "bob", { level: "use" }),
      wire("grant", { card: "vault" }, "alice", { level: "control", ops: ["secrets.read.KEY"] }),
    ],
    {
      cards: [
        {
          id: "api",
          capabilities: { proxy: config },
          links: [{ relation: "uses", toCardId: "vault", config: {} }],
          grantedBy: "alice",
        },
        { id: "vault", capabilities: { values_meta: {} } },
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
      readSecret: async (memberId: MemberId, ref: SecretRef) => {
        reads.push({ memberId, ref });
        if (more.failRead === true) throw new PluginError("not-found", "no key");
        return SECRET;
      },
    },
  };
}

const resolve = (more: Parameters<typeof deps>[0] = {}, caller = "bob", method = "POST") =>
  resolveProxy(deps(more).deps, caller as MemberId, "api", method);

describe("resolveProxy", () => {
  it("reads the key as the Member who configured it and adds it after the fixed headers", async () => {
    const { deps: d, reads } = deps();
    expect(await resolveProxy(d, "bob" as MemberId, "api", "POST")).toEqual({
      ok: true,
      baseUrl: "https://api.anthropic.com",
      url: "https://api.anthropic.com/",
      headers: [
        { name: "anthropic-version", value: "2023-06-01" },
        { name: "x-api-key", value: SECRET },
      ],
    });
    expect(reads).toEqual([{ memberId: "alice", ref: { storeId: "vault", key: "KEY" } }]);
  });

  it("takes a Wire that names proxy.call", async () => {
    const wires = [
      wire("caller", { card: "api" }, "bob", { level: "use", ops: ["proxy.call"] }),
      wire("grant", { card: "vault" }, "alice", { level: "control", ops: ["secrets.read.KEY"] }),
    ];
    expect((await resolve({ wires })).ok).toBe(true);
  });

  const refusal = async (target: Promise<ProxyTarget>) => {
    const answer = await target;
    return answer.ok ? null : [answer.status, answer.code];
  };

  it("refuses a caller with no Wire, a view Wire, an Ask or a passkey", async () => {
    expect(await refusal(resolve({}, "carol"))).toEqual([403, "refused"]);
    const only = (more: Parameters<typeof wire>[3]) => [
      wire("caller", { card: "api" }, "bob", more),
      wire("grant", { card: "vault" }, "alice", { level: "control", ops: ["secrets.read.KEY"] }),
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

  it("stops when the configurer no longer reads the key, while paused, and for another method", async () => {
    // A uses link never reaches past the Wires of the vault: `use` on the vault reads no secret.
    const revoked = [
      wire("caller", { card: "api" }, "bob", { level: "use" }),
      wire("grant", { card: "vault" }, "alice", { level: "use" }),
    ];
    const { deps: d, reads } = deps({ wires: revoked });
    const stopped = await resolveProxy(d, "bob" as MemberId, "api", "POST");
    expect(stopped.ok ? null : [stopped.status, stopped.code]).toEqual([403, "refused"]);
    // A `use` caller never learns the name of the key.
    expect(stopped.ok ? "" : stopped.message).not.toContain("KEY");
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

  it("refuses a proxy with no config, hides missing/unwired cards as 403, and 404s wired non-proxies", async () => {
    const { deps: d } = deps({
      config: {},
      wires: [
        wire("caller", { card: "api" }, "bob", { level: "use" }),
        wire("vault-use", { card: "vault" }, "bob", { level: "use" }),
      ],
    });
    expect(await refusal(resolveProxy(d, "bob" as MemberId, "api", "POST"))).toEqual([409, "invalid"]);
    expect(await refusal(resolveProxy(d, "bob" as MemberId, "vault", "POST"))).toEqual([404, "not-found"]);
    expect(await refusal(resolveProxy(d, "carol" as MemberId, "vault", "POST"))).toEqual([403, "refused"]);
    expect(await refusal(resolveProxy(d, "carol" as MemberId, "missing", "POST"))).toEqual([403, "refused"]);
  });
});

describe("the proxy route", () => {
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
  const target = {
    ok: true as const,
    baseUrl: "https://api.example.com/v1",
    headers: [{ name: "authorization", value: `Bearer ${SECRET}` }],
  };

  function proxy(answer: Response, request: Request, signedIn = true) {
    const sent: Request[] = [];
    const response = serveProxy(request, {
      verify: async () => (signedIn ? identity : null),
      // As the kernel does it: the URL of the route below the base URL.
      resolve: async (_identity, call): Promise<ProxyTarget> => ({
        ...target,
        url: upstreamUrl(target.baseUrl, call.route.rest, call.route.search)!.href,
      }),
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
      new Request("https://kit.example.com/proxy/api/chat?x=1", {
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
    const url = "https://kit.example.com/proxy/api/x";
    expect(await statusOf(new Request(url, { headers: { origin: "https://evil.com" } }))).toBe(403);
    expect(await statusOf(new Request(url, { headers: { "sec-fetch-site": "cross-site" } }))).toBe(403);
    expect(await statusOf(new Request(url), false)).toBe(401);
    expect(await statusOf(new Request("https://kit.example.com/proxy/a.b/x"))).toBe(404);
    expect(await statusOf(new Request(url, { headers: { origin: "https://kit.example.com" } }))).toBe(200);
  });
});
