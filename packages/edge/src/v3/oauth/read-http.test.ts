import { buildGraph } from "@kitshn/core";
import { it, expect, vi } from "vitest";
import { C, M, leaf, world, wire, onRoom, onCard } from "../../../../core/src/testkit.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { readHttp, type ReadAuthority } from "./read-http.ts";
import { readResource, resourceMetadataUrl } from "./discovery.ts";

const issuer = "https://kit.example.com";
const url = readResource(issuer);
const bearer = "koat_" + "b".repeat(43);
const headers = { "content-type": "application/json", authorization: "Bearer " + bearer };
const rpc = (method: string, params: unknown = {}) =>
  JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 });
const post = (body: string, extra: Record<string, string> = {}) =>
  new Request(url, { method: "POST", headers: { ...headers, ...extra }, body });
async function fixture() {
  const app = leaf("reader", "oauth");
  const graph = buildGraph(
    world(
      [
        wire("owner", onRoom("work"), "alice", { level: "control" }),
        wire("read", onCard("doc"), app.id, { ops: ["card.read"], endsAt: 100 }),
      ],
      { members: [app] },
    ),
  );
  const grant: NonNullable<ReturnType<ReadAuthority["lookup"]>> = {
    graph,
    connection: {
      memberId: app.id,
      grantorId: M("alice"),
      expiresAt: 100,
      revokedAt: null,
      cardIds: [C("doc")],
    },
    token: { issuer, resource: url, scope: "mcp:read", expiresAt: 50, revokedAt: null },
  };
  const hash = await sha256Hex(bearer);
  const lookup = vi.fn((digest: string) => (digest === hash ? grant : null));
  const authority: ReadAuthority = { issuer, lookup, now: () => 10, availability: () => "off" };
  return { grant, lookup, authority, send: (req: Request) => readHttp(req, authority) };
}
it("requires a bearer for every method and ignores ambient browser credentials", async () => {
  const { lookup, send } = await fixture();
  for (const method of ["GET", "POST", "DELETE"]) {
    const response = await send(
      new Request(url, {
        method,
        headers: { cookie: "session=fixture", "cf-access-jwt-assertion": "fixture" },
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(resourceMetadataUrl(issuer));
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(lookup).not.toHaveBeenCalled();
});
it("binds the current token to the issuer, resource, scope and independent expiry", async () => {
  for (const change of [
    { issuer: "https://other.example.com" },
    { resource: issuer + "/mcp" },
    { scope: "mcp:action" },
    { expiresAt: 10 },
    { expiresAt: NaN },
    { revokedAt: 0 },
  ]) {
    const { send, grant } = await fixture();
    Object.assign(grant.token, change);
    for (const method of ["initialize", "ping", "tools/list", "tools/call"])
      expect((await send(post(rpc(method)))).status).toBe(401);
  }
  const { grant, send } = await fixture();
  expect((await send(post(rpc("tools/list")))).status).toBe(200);
  grant.connection = { ...grant.connection, revokedAt: 10 };
  expect((await send(post(rpc("tools/list")))).status).toBe(401);
});
it("serves stateless reads and negotiates supported MCP versions", async () => {
  const { send } = await fixture();
  for (const method of ["GET", "DELETE"])
    expect((await send(new Request(url, { method, headers }))).status).toBe(method === "GET" ? 405 : 204);
  for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const response = await send(post(rpc("initialize", { protocolVersion: version })));
    expect(await response.json()).toMatchObject({ result: { protocolVersion: version } });
  }
  expect((await send(post(rpc("ping"), { "mcp-protocol-version": "unknown" }))).status).toBe(400);
  expect(
    (await send(post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })))).status,
  ).toBe(202);
  const result = await send(
    post(rpc("tools/call", { name: "kitshn.cards.get", arguments: { cardId: "doc" } })),
  );
  expect(await result.json()).toMatchObject({
    result: { isError: false, structuredContent: { data: { cardId: "doc" } } },
  });
});
it("bounds the body and rejects unsupported paths, origins and representations", async () => {
  const { send, lookup } = await fixture();
  for (const other of [url + "?test", url + "/", issuer + "/mcp", "https://other.example.com/oauth/mcp"])
    expect((await send(new Request(other, { headers }))).status).toBe(404);
  expect((await send(post("{}", { origin: "https://other.example.com" }))).status).toBe(403);
  expect((await send(post("{}", { "content-type": "text/plain" }))).status).toBe(415);
  expect((await send(post("{}", { accept: "text/html" }))).status).toBe(406);
  expect((await send(post("x".repeat(16385)))).status).toBe(413);
  expect(lookup).not.toHaveBeenCalled();
  expect((await send(post("{"))).status).toBe(400);
  expect((await send(post("[]"))).status).toBe(400);
});

it("returns a discovery challenge with an invalid-token error after disconnect", async () => {
  const { grant, send } = await fixture();
  grant.connection = { ...grant.connection, revokedAt: 0 };
  const response = await send(post(rpc("tools/list")));
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  expect(await response.json()).toMatchObject({ error: "invalid_token" });
});

it.each(["disabled", "lockdown"] as const)(
  "gates %s before credentials and again before lookup",
  async (state) => {
    const { authority, send, lookup } = await fixture();
    const status = state === "disabled" ? 404 : 423;
    authority.availability = () => state;
    for (const req of [new Request(url), post(rpc("ping"))]) {
      const response = await send(req);
      expect(response.status).toBe(status);
      expect(response.headers.has("www-authenticate")).toBe(false);
      expect(await response.text()).toBe("");
    }
    let first = true;
    authority.availability = () => {
      if (first) {
        first = false;
        return "off";
      }
      return state;
    };
    expect((await send(post(rpc("ping")))).status).toBe(status);
    expect(lookup).not.toHaveBeenCalled();
  },
);

it("keeps authorized reads available during ordinary Pause", async () => {
  const { authority, send } = await fixture();
  authority.availability = () => "pause";
  const response = await send(
    post(rpc("tools/call", { name: "kitshn.cards.get", arguments: { cardId: "doc" } }), {
      origin: issuer,
      accept: "application/json, text/event-stream",
    }),
  );
  expect(await response.json()).toMatchObject({ result: { isError: false } });
});
it("protects success and error responses and distinguishes missing and invalid credentials", async () => {
  const { send } = await fixture();
  for (const req of [
    post(rpc("ping")),
    post("{"),
    new Request(url),
    new Request(url, { headers }),
    new Request(url, { method: "PUT", headers }),
  ]) {
    const response = await send(req);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    if (response.status === 405) expect(response.headers.get("allow")).toBe("POST, DELETE");
  }
  for (const authorization of ["Bearer malformed", "Bearer koat_" + "z".repeat(43)]) {
    const response = await send(post(rpc("ping"), { authorization }));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  }
  expect((await send(new Request(url))).headers.get("www-authenticate")).not.toContain("invalid_token");
});
