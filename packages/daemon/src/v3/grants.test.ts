import {
  buildGraph,
  placeGrantTable,
  type Card,
  type CardId,
  type DaemonGrants,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from "jose";
import { Schema } from "effect";
import { describe, expect, it, onTestFinished } from "vitest";
import { ACCESS_TOKEN_HEADER, AccessTable, GrantTable, verifyVisitor } from "./grants.ts";
import { CardAccess, CardGrants } from "./protocol.ts";
import { C } from "./testkit.ts";
import { tunnelGate } from "./tunnel-gate.ts";

const M = (id: string) => id as MemberId;
const row = (externalId: string, level: "view" | "use" | "control", needsPasskey = false) => ({
  leafId: M(externalId.split("@")[0]!),
  verifier: "person" as const,
  externalId,
  level,
  needsPasskey,
});
const table = (cardId: string, rows: DaemonGrants["rows"], isPublic = false): DaemonGrants => ({
  cardId: C(cardId),
  public: isPublic,
  rows,
});
const person = (externalId: string, passkey = false) => ({
  verifier: "person" as const,
  externalId,
  passkey,
});

describe("grant table (K-706)", () => {
  it("answers check by level, passkey and public view, and refuses unknown cards", () => {
    const grants = new GrantTable();
    grants.replace(
      [table("app", [row("ann@x.io", "use"), row("bob@x.io", "control", true)]), table("site", [], true)],
      "h1",
    );
    expect(grants.check(C("app"), person("ann@x.io"), "use").allowed).toBe(true);
    expect(grants.check(C("app"), person("ann@x.io"), "control").allowed).toBe(false);
    expect(grants.check(C("app"), person("bob@x.io"), "control").allowed).toBe(false);
    expect(grants.check(C("app"), person("bob@x.io", true), "control").allowed).toBe(true);
    expect(
      grants.check(C("app"), { verifier: "token", externalId: "ann@x.io", passkey: false }, "view").allowed,
    ).toBe(false);
    expect(grants.check(C("site"), null, "view").allowed).toBe(true);
    expect(grants.check(C("site"), null, "use").allowed).toBe(false);
    expect(grants.check(C("gone"), person("ann@x.io"), "view").allowed).toBe(false);
  });

  it("tells listeners only the cards whose grants changed", () => {
    const grants = new GrantTable();
    grants.replace([table("a", [row("ann@x.io", "use")]), table("b", [])], "h1");
    const heard: CardId[][] = [];
    grants.onChange((changed) => heard.push([...changed]));
    grants.replace([table("a", [row("ann@x.io", "use")]), table("c", [])], "h2");
    grants.replace([table("a", [row("ann@x.io", "use")]), table("c", [])], "h3");
    expect(heard).toEqual([[C("b"), C("c")]]);
    expect(grants.hash).toBe("h3");
  });

  it("decodes the table that placeGrantTable in @kitshn/core computes", () => {
    const graph = buildGraph({
      rooms: [{ id: "lab" as RoomId, parentRoomId: null, name: "Lab" }],
      cards: [
        {
          id: C("mac"),
          placeId: null,
          roomId: "lab" as RoomId,
          name: "mac",
          icon: null,
          notes: "",
          capabilities: { place: { version: 1, config: {}, grantedBy: null } },
          links: [],
          tags: [],
        },
        {
          id: C("app"),
          placeId: C("mac"),
          roomId: "lab" as RoomId,
          name: "app",
          icon: null,
          notes: "",
          capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
          links: [],
          tags: [],
        },
      ] satisfies Card[],
      members: [{ kind: "leaf", id: M("ann"), name: "Ann", verifier: "person", externalId: "ann@x.io" }],
      wires: [
        {
          id: "w1" as WireId,
          targetKind: "room",
          targetId: "lab" as RoomId,
          who: M("ann"),
          level: "use",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    const tables = [...placeGrantTable(graph, C("mac"), 0).values()];
    const decoded = tables.map((entry) =>
      Schema.decodeUnknownSync(CardGrants)(JSON.parse(JSON.stringify(entry))),
    );
    const grants = new GrantTable();
    grants.replace(decoded, "h");
    expect(grants.check(C("app"), person("ann@x.io"), "use").allowed).toBe(true);
    expect(grants.check(C("app"), person("ann@x.io"), "control").allowed).toBe(false);
  });
});

describe("visitor check from the Access token", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const team = "team.cloudflareaccess.com";
  const now = Math.floor(Date.now() / 1000);
  const fresh = { email: "Ann@X.io", iat: now - 1 };
  const mfa = { aud: "aud-mfa", passkey: false, passkeyAfter: now - 2, passkeyBefore: now };
  const shared = {
    aud: mfa.aud,
    passkey: false,
    passkeyBefore: now,
    passkeyFor: { after: mfa.passkeyAfter, emails: ["ann@x.io"] },
  };
  const access = new AccessTable();
  access.replace(team, [
    {
      cardId: C("app"),
      audiences: [{ aud: "aud-app", passkey: false }, { aud: "aud-passkey", passkey: true }, mfa],
    },
  ]);
  const sign = (claims: Record<string, unknown>, aud: string | string[], issuer = `https://${team}`) =>
    new SignJWT({ exp: now + 300, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(issuer)
      .setAudience(aud)
      .sign(privateKey);
  const verify = async (token: string) =>
    verifyVisitor(access, C("app"), { "Cf-Access-Jwt-Assertion": token }, () => jwks);

  it("keeps public files and guest tokens on their own paths", async () => {
    const grants = new GrantTable();
    const cardId = C("app");
    const hostname = "127.0.0.1";
    const current = new AccessTable();
    const audiences = [{ aud: "root", passkey: false }];
    const paths = [
      { hostname, path: "/assets/private/*", aud: "guest" },
      { hostname, path: "/assets/*", aud: null },
      { hostname, path: "/assets/x", aud: "guest" },
      { hostname, path: "/favicon.ico", aud: null },
      { hostname, path: "/guest", aud: "guest" },
      { hostname, path: "/api/guest/*", aud: "guest" },
      { hostname: "other.example", path: "/secret", aud: null },
    ];
    grants.replace([{ ...table("app", [row("ann@x.io", "view")]), tunnelHosts: [hostname] }], "h");
    current.replace(team, [{ cardId, audiences, paths }]);
    let received: Record<string, string> = {};
    const origin = Bun.serve({
      hostname,
      port: 0,
      fetch: (req) => {
        received = Object.fromEntries(
          [...req.headers.entries()].filter(([key]) => key.startsWith("cf-access-") || key === "cookie"),
        );
        return new Response(req.method + " " + new URL(req.url).pathname);
      },
    });
    onTestFinished(() => void origin.stop(true));
    const gate = await tunnelGate(
      grants,
      current,
      () => [
        { plugin: "test", kind: "tunnel", cardId, hostname, service: { kind: "port", port: origin.port! } },
      ],
      0,
      () => jwks,
    );
    onTestFinished(() => gate.stop());
    const request = async (path: string, token?: string, method = "GET") => {
      const response = await fetch("http://" + hostname + ":" + gate.port + path, {
        headers: {
          "cf-access-client-id": "ignored",
          "cf-access-authenticated-user-email": "other@example.com",
          cookie: "CF_Authorization=private; app=value",
          ...(token ? { [ACCESS_TOKEN_HEADER]: token } : {}),
        },
        method,
        keepalive: false,
      });
      return [response.status, await response.text()];
    };
    const guest = await sign({ email: "guest@example.com" }, "guest");
    expect(await request("/favicon.ico?v=2")).toEqual([200, "GET /favicon.ico"]);
    expect(received).toEqual({ cookie: "app=value" });
    expect(await request("/assets/app-A.js", undefined, "HEAD")).toEqual([200, ""]);
    expect(await request("/assets/app-A.js", undefined, "POST")).toEqual([403, ""]);
    for (const path of [
      "/secret",
      "/guest",
      "/assets/private/a",
      "/assets/x",
      "/assets/x/child",
      "/assets/%2fprivate/a",
      "/assets//private/a",
      "/favicon.ico.bak",
      "/api/guestbook",
    ]) {
      expect(await request(path), path).toEqual([403, ""]);
    }
    expect(await request("/guest", guest)).toEqual([200, "GET /guest"]);
    expect(received).toEqual({ cookie: "app=value", [ACCESS_TOKEN_HEADER]: guest });
    current.replace(team, [{ cardId, audiences, paths: paths.toReversed() }]);
    expect(await request("/assets/x")).toEqual([403, ""]);
    expect(await request("/api/guest/redeem", guest, "POST")).toEqual([200, "POST /api/guest/redeem"]);
    expect(await request("/", guest)).toEqual([403, ""]);
    expect(await request("/", await sign(fresh, "root"))).toEqual([200, "GET /"]);
    for (const token of [
      await sign(fresh, "root"),
      await sign(fresh, ["guest", "root"]),
      await sign(fresh, "guest", "https://other.example"),
      await sign({ ...fresh, exp: now - 5 }, "guest"),
      guest + "x",
    ]) {
      expect(await request("/guest", token)).toEqual([403, ""]);
    }
    current.replace(team, [{ cardId, audiences }]);
    expect(await request("/guest", guest)).toEqual([403, ""]);
    expect(await request("/favicon.ico")).toEqual([403, ""]);
    current.replace(team, [{ cardId, audiences, paths }]);
    // Without kitshn nobody can be let in for now, which is no refusal of this visitor.
    grants.authority = () => false;
    expect(await request("/favicon.ico")).toEqual([503, ""]);
  });

  it("forwards OAuth and MCP methods only on the paired T3 tunnel with explicit path evidence", async () => {
    const cardId = C("app");
    const site = "t3-studio.example.com";
    const hostname = "t3-studio-mcp.example.com";
    const grants = new GrantTable();
    const current = new AccessTable();
    const grant = {
      ...table("app", [row("ann@x.io", "view", true)]),
      capabilities: ["external:t3"],
      tunnelHosts: [site, hostname],
    };
    grants.replace([grant], "h");
    const post = [
      {
        path: "/oauth/mcp/register",
        contentType: "application/json",
        body: '{"redirect_uris":["https://client.example.com/callback"]}',
        authorization: null,
      },
      {
        path: "/oauth/mcp/token",
        contentType: "application/x-www-form-urlencoded",
        body: "grant_type=authorization_code&code=synthetic",
        authorization: null,
      },
      {
        path: "/mcp",
        contentType: "application/json",
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
        authorization: "Bearer synthetic",
      },
    ];
    const discovery = [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource/mcp",
    ];
    const paths = [...post.map(({ path }) => path), ...discovery].map((path) => ({
      hostname,
      path,
      aud: null,
    }));
    const policy = { cardId, audiences: [], paths: paths.map((rule) => ({ ...rule, t3McpSite: site })) };
    current.replace(team, [Schema.decodeUnknownSync(CardAccess)(policy)]);
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/mcp" && !req.headers.has("authorization"))
          return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
        return Response.json({
          method: req.method,
          url: req.url,
          body: await req.text(),
          authorization: req.headers.get("authorization"),
          cookie: req.headers.get("cookie"),
          access: req.headers.get(ACCESS_TOKEN_HEADER),
          contentType: req.headers.get("content-type"),
        });
      },
    });
    onTestFinished(() => void origin.stop(true));
    const service = { kind: "port" as const, port: origin.port! };
    const mcp = { plugin: "t3", kind: "tunnel" as const, cardId, hostname, service };
    const ui = { ...mcp, hostname: site };
    let routes = [ui, mcp];
    const gate = await tunnelGate(
      grants,
      current,
      () => routes,
      0,
      () => jwks,
    );
    onTestFinished(() => gate.stop());
    const send = (path: string, method = "POST", host = hostname, input?: (typeof post)[number]) =>
      fetch("http://127.0.0.1:" + gate.port + path, {
        method,
        keepalive: false,
        headers: {
          host,
          [ACCESS_TOKEN_HEADER]: "ignored",
          cookie: "CF_Authorization=ignored; app=value",
          ...(input && { "content-type": input.contentType }),
          ...(input?.authorization && { authorization: input.authorization }),
        },
        ...(input && { body: input.body }),
      });
    for (const input of post) {
      const { path, contentType, authorization, body } = input;
      const response = await send(path, "POST", hostname, input);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toEqual({
        method: "POST",
        url: "http://" + hostname + path,
        authorization,
        contentType,
        cookie: "app=value",
        access: null,
        body,
      });
      expect((await send(path, "POST", site)).status).toBe(403);
      expect((await send(path, "DELETE")).status).toBe(path === "/mcp" ? 401 : 403);
      expect((await send(path, "DELETE", site)).status).toBe(403);
      expect((await send(path, "PUT")).status).toBe(403);
    }
    const challenge = await send("/mcp");
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toBe("Bearer");
    for (const path of discovery) {
      expect((await send(path, "GET")).status).toBe(200);
      expect((await send(path, "HEAD")).status).toBe(200);
    }
    for (const path of [
      ...discovery,
      "/",
      "/oauth/mcp/authorize",
      "/oauth/mcp/approval",
      "/oauth/mcp/decision",
      "/oauth/mcp/revoke",
      "/mcp/",
    ]) {
      expect((await send(path)).status, path).toBe(403);
    }
    expect((await send("/", "GET", site)).status).toBe(403);
    const approval = async () =>
      fetch("http://127.0.0.1:" + gate.port + "/oauth/mcp/authorize", {
        keepalive: false,
        headers: { host: hostname, [ACCESS_TOKEN_HEADER]: await sign(fresh, mfa.aud) },
      });
    current.replace(team, [Schema.decodeUnknownSync(CardAccess)({ ...policy, audiences: [shared] })]);
    expect((await approval()).status).toBe(200);
    current.replace(team, [policy]);
    expect((await approval()).status).toBe(403);
    for (routes of [
      [ui],
      [mcp],
      [ui, { ...mcp, plugin: "other" }],
      [{ ...ui, cardId: C("other") }, mcp],
      [{ ...ui, service: { ...service, port: 1 } }, mcp],
    ]) {
      expect((await send("/mcp")).status).toBe(403);
      expect((await send("/mcp", "DELETE")).status).toBe(403);
    }
    routes = [ui, mcp];
    grants.replace([{ ...grant, capabilities: ["external:other"] }], "other");
    expect((await send("/mcp")).status).toBe(403);
    grants.replace([grant], "h");
    current.replace(team, [{ ...policy, paths }]);
    expect((await send("/mcp")).status).toBe(403);
    current.replace(team, [policy]);
    grants.authority = () => false;
    expect((await send("/mcp")).status).toBe(503);
  });

  it("reads a person, a passkey login and a service token", async () => {
    expect(await verify(await sign({ email: "Ann@X.io" }, "aud-app"))).toEqual(person("ann@x.io"));
    expect(await verify(await sign({ email: "ann@x.io" }, "aud-passkey"))).toEqual(person("ann@x.io", true));
    expect(await verify(await sign({ common_name: "client-1" }, "aud-app"))).toEqual({
      verifier: "token",
      externalId: "client-1",
      passkey: false,
    });
  });

  it("accepts only whole epoch seconds for the optional Access policy cutoff", () => {
    const decode = (passkeyAfter: unknown) =>
      Schema.decodeUnknownSync(CardAccess)({ cardId: "app", audiences: [{ ...mfa, passkeyAfter }] });
    expect(decode(mfa.passkeyAfter).audiences).toEqual([mfa]);
    for (const invalid of [-1, 0.5, "1", null]) expect(() => decode(invalid)).toThrow();
  });

  it("requires an unambiguous person and a current token issued strictly after the cutoff", async () => {
    expect(await verify(await sign(fresh, [mfa.aud]))).toEqual(person("ann@x.io", true));
    expect(await verify(await sign(fresh, "aud-app"))).toEqual(person("ann@x.io"));
    for (const claims of [
      { iat: undefined },
      { iat: mfa.passkeyAfter - 1 },
      { iat: mfa.passkeyAfter },
      { iat: now },
      { iat: now - 0.5 },
      { iat: now + 60 },
      { exp: undefined },
      { exp: now + 300.5 },
    ]) {
      expect(await verify(await sign({ ...fresh, ...claims }, mfa.aud))).toEqual(person("ann@x.io"));
    }
    expect(await verify(await sign({ ...fresh, exp: now }, mfa.aud))).toBeNull();
    expect(await verify(await sign({ ...fresh, email: "" }, mfa.aud))).toBeNull();
    expect(await verify(await sign({ ...fresh, email: "bad" }, mfa.aud))).toEqual(person("bad"));
    expect(await verify(await sign({ common_name: "service", iat: fresh.iat }, mfa.aud))).toEqual({
      verifier: "token",
      externalId: "service",
      passkey: false,
    });
    expect(await verify(await sign({ ...fresh, common_name: "service" }, mfa.aud))).toEqual(
      person("ann@x.io"),
    );
    for (const other of ["aud-app", "aud-other", "aud-passkey"])
      expect(await verify(await sign(fresh, [mfa.aud, other]))).toEqual(person("ann@x.io"));
  });

  it("rechecks only eligible people on shared hosts and drops proof when membership changes", async () => {
    const current = new AccessTable();
    const cardId = C("app");
    const apply = (entry: CardAccess["audiences"][number]) =>
      current.replace(team, [{ cardId, audiences: [entry] }]);
    const check = async (claims: Record<string, unknown> = fresh, aud: string | string[] = mfa.aud) =>
      verifyVisitor(current, cardId, { [ACCESS_TOKEN_HEADER]: await sign(claims, aud) }, () => jwks);
    // A daemon that drops the new optional field sees no audience-wide proof.
    const previous = Schema.Struct({
      aud: Schema.String,
      passkey: Schema.Boolean,
      passkeyAfter: Schema.optionalKey(Schema.Int),
      passkeyBefore: Schema.optionalKey(Schema.Int),
    });
    apply(Schema.decodeUnknownSync(previous)(shared));
    expect(await check()).toEqual(person("ann@x.io"));
    apply({ ...shared, passkeyAfter: mfa.passkeyAfter });
    expect(await check()).toEqual(person("ann@x.io"));
    apply({ ...shared, passkeyBefore: fresh.iat });
    const closed: CardId[] = [];
    current.onChange((cards) => closed.push(...cards));
    let checks = 0;
    current.requestCheck = () => {
      checks++;
      apply(shared);
    };
    expect(await check({ ...fresh, email: "bo@x.io" })).toEqual(person("bo@x.io"));
    expect(await check({ ...fresh, common_name: "service" })).toEqual(person("ann@x.io"));
    expect(await check({ common_name: "service" })).toEqual({
      verifier: "token",
      externalId: "service",
      passkey: false,
    });
    expect(await check(fresh, [mfa.aud, "other"])).toEqual(person("ann@x.io"));
    expect(await check({ ...fresh, iat: mfa.passkeyAfter })).toEqual(person("ann@x.io"));
    expect(await check({ ...fresh, exp: now })).toBeNull();
    expect(checks).toBe(0);
    expect(await check()).toEqual(person("ann@x.io", true));
    expect(checks).toBe(1);
    expect(closed).toEqual([]);
    apply({ ...shared, passkeyFor: { ...shared.passkeyFor, emails: ["bo@x.io"] } });
    expect(await check()).toEqual(person("ann@x.io"));
    expect(closed).toEqual([cardId]);
    apply({ ...shared, passkeyFor: { ...shared.passkeyFor, emails: ["bo@x.io"], after: fresh.iat } });
    expect(closed).toEqual([cardId, cardId]);
  });

  it("waits for a newer observation and refuses a policy change during the wait", async () => {
    const current = new AccessTable();
    const cardId = C("app");
    const headers = { [ACCESS_TOKEN_HEADER]: await sign(fresh, mfa.aud) };
    const apply = (entry: typeof mfa) => current.replace(team, [{ cardId, audiences: [entry] }]);
    apply({ ...mfa, passkeyBefore: fresh.iat });
    let calls = 0;
    const closed: CardId[] = [];
    current.onChange((cards) => closed.push(...cards));
    current.requestCheck = () => {
      calls++;
      apply(mfa);
    };
    const check = () => verifyVisitor(current, cardId, headers, () => jwks);
    expect(await Promise.all([check(), check()])).toEqual([
      person("ann@x.io", true),
      person("ann@x.io", true),
    ]);
    expect(calls).toBe(1);
    expect(closed).toEqual([]);
    apply({ ...mfa, passkeyBefore: fresh.iat });
    current.requestCheck = () =>
      current.replace(team, [{ cardId, audiences: [{ aud: mfa.aud, passkey: false }] }]);
    expect(await check()).toBeNull();
    expect(closed).toEqual([cardId, cardId]);
  });

  it("checks again when another login joined an earlier observation", async () => {
    const current = new AccessTable();
    const cardId = C("app");
    let before = now - 4;
    const apply = () =>
      current.replace(team, [
        { cardId, audiences: [{ ...mfa, passkeyAfter: now - 6, passkeyBefore: before }] },
      ]);
    apply();
    let calls = 0;
    current.requestCheck = () => {
      before = ++calls === 1 ? now - 2 : now;
      apply();
    };
    const check = async (iat: number) =>
      verifyVisitor(
        current,
        cardId,
        { [ACCESS_TOKEN_HEADER]: await sign({ ...fresh, iat }, mfa.aud) },
        () => jwks,
      );
    expect(await Promise.all([check(now - 3), check(now - 1)])).toEqual([
      person("ann@x.io", true),
      person("ann@x.io", true),
    ]);
    expect(calls).toBe(2);
  });

  it("rejects conflicting rules and an Access change during verification", async () => {
    const current = new AccessTable();
    const headers = { [ACCESS_TOKEN_HEADER]: await sign(fresh, mfa.aud) };
    current.replace(team, [{ cardId: C("app"), audiences: [mfa, { aud: mfa.aud, passkey: false }] }]);
    expect(await verifyVisitor(current, C("app"), headers, () => jwks)).toEqual(person("ann@x.io"));
    const cards = [{ cardId: C("app"), audiences: [mfa] }];
    current.replace(team, [{ cardId: C("app"), audiences: [] }, ...cards]);
    expect(await verifyVisitor(current, C("app"), headers, () => jwks)).toBeNull();
    current.replace(team, cards);
    const beforeCutoffChange = verifyVisitor(current, C("app"), headers, () => jwks);
    current.replace(team, [{ cardId: C("app"), audiences: [{ ...mfa, passkeyAfter: now }] }]);
    expect(await beforeCutoffChange).toBeNull();
    current.replace(team, cards);
    const pending = verifyVisitor(current, C("app"), headers, () => jwks);
    current.replace("other.example.com", cards);
    expect(await pending).toBeNull();
  });

  it("gates private HTTP and ends an upgraded stream when only the cutoff advances", async () => {
    const grants = new GrantTable();
    const current = new AccessTable();
    const cardId = C("app");
    const apply = (passkeyAfter: number) =>
      current.replace(team, [{ cardId, audiences: [{ ...mfa, passkeyAfter }] }]);
    grants.replace([{ ...table("app", [row("ann@x.io", "view", true)]), tunnelHosts: ["127.0.0.1"] }], "h");
    apply(mfa.passkeyAfter);
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("private")),
      websocket: {
        open(ws) {
          ws.send("ok");
        },
        message() {},
      },
    });
    onTestFinished(() => void origin.stop(true));
    const gate = await tunnelGate(
      grants,
      current,
      () => [
        {
          plugin: "test",
          kind: "tunnel",
          cardId,
          hostname: "127.0.0.1",
          service: { kind: "port", port: origin.port! },
        },
      ],
      0,
      () => jwks,
    );
    onTestFinished(() => gate.stop());
    const host = "127.0.0.1:" + gate.port;
    const headers = { [ACCESS_TOKEN_HEADER]: await sign(fresh, mfa.aud) };
    // Longer than the 90 s that `cloudflared` keeps an idle connection.
    const idle = (await fetch("http://" + host)).headers.get("keep-alive");
    expect(Number(/^timeout=(\d+)/.exec(idle ?? "")?.[1])).toBeGreaterThan(90);
    const request = (token = headers[ACCESS_TOKEN_HEADER]) =>
      fetch("http://" + host, { headers: { [ACCESS_TOKEN_HEADER]: token }, keepalive: false });
    const [header, payload] = headers[ACCESS_TOKEN_HEADER].split(".");
    expect((await request(`${header}.${payload}.invalid`)).status).toBe(403);
    expect((await request(await sign({ ...fresh, iat: mfa.passkeyAfter }, mfa.aud))).status).toBe(403);
    expect((await request(await sign(fresh, ["aud-app", mfa.aud]))).status).toBe(403);
    expect((await request(await sign({ ...fresh, email: "bob@x.io" }, mfa.aud))).status).toBe(403);
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("private");
    const ws = new WebSocket("ws://" + host, { headers } as never);
    onTestFinished(() => ws.close());
    const closed = new Promise<void>((resolve) => (ws.onclose = () => resolve()));
    const message = await new Promise<unknown>((resolve, reject) => {
      ws.onmessage = (event) => resolve(event.data);
      ws.onerror = () => reject(new Error("upgrade failed"));
    });
    expect(message).toBe("ok");
    current.replace(team, [
      { cardId, audiences: [mfa] },
      { cardId: C("other"), audiences: [] },
    ]);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    apply(fresh.iat);
    await closed;
    expect((await request()).status).toBe(403);
  });

  it("refuses a token of another application or issuer, and a missing token", async () => {
    expect(await verify(await sign({ email: "ann@x.io" }, "aud-other"))).toBeNull();
    expect(await verify(await sign({ email: "ann@x.io" }, "aud-app", "https://evil.example"))).toBeNull();
    expect(await verifyVisitor(access, C("app"), {}, () => jwks)).toBeNull();
    expect(
      await verifyVisitor(access, C("other"), { "cf-access-jwt-assertion": "x" }, () => jwks),
    ).toBeNull();
  });
});
