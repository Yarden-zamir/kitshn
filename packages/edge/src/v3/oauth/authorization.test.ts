import { buildGraph } from "@kitshn/core";
import { M, world } from "../../../../core/src/testkit.ts";
import { it, expect } from "vitest";
import { prepareConsent, type AuthorizationContext } from "./authorization.ts";
import { registerClient } from "./registration.ts";
import { authorizationEndpoint, readResource } from "./discovery.ts";

const issuer = "https://kit.example.com";
const redirect = "https://agent.example.org/callback";
const graph = buildGraph(world());
async function proposal(refresh = true) {
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, [
    "sign",
    "verify",
  ]);
  if (!("type" in key)) throw new Error("Expected a symmetric key");
  const response = await registerClient(
    new Request(issuer + "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Reader",
        redirect_uris: [redirect],
        grant_types: refresh ? ["authorization_code", "refresh_token"] : ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "mcp:read",
      }),
    }),
    issuer,
    key,
  );
  expect(response.status).toBe(201);
  const { client_id } = (await response.json()) as { client_id: string };
  const context: AuthorizationContext = {
    issuer,
    key,
    personId: M("alice"),
    current: () => ({ graph, mode: "off" }),
  };
  const url = new URL(authorizationEndpoint(issuer));
  url.search = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    resource: readResource(issuer),
    response_type: "code",
    code_challenge: "a".repeat(42) + "A",
    code_challenge_method: "S256",
    state: "random + value & %",
    scope: "mcp:read",
  }).toString();
  const prepare = (target = url, ctx = context) => prepareConsent(new Request(target), ctx);
  return { prepare, url, context };
}
it("binds only the registered return URL, read scope and signed-in person to a proposal", async () => {
  const { prepare, url } = await proposal();
  for (const scope of [null, "mcp:read", "mcp:read offline_access"]) {
    if (scope === null) url.searchParams.delete("scope");
    else url.searchParams.set("scope", scope);
    expect(await prepare()).toMatchObject({
      ok: true,
      request: {
        initiatorId: "alice",
        allowsRefresh: true,
        returnOrigin: "https://agent.example.org",
        redirectUri: redirect,
        state: "random + value & %",
        scope: "mcp:read",
        resource: readResource(issuer),
      },
    });
  }
});
it("rejects conflicting parameters and unsupported authority without a callback", async () => {
  const { prepare, url } = await proposal();
  for (const key of url.searchParams.keys()) {
    const duplicate = new URL(url);
    duplicate.searchParams.append(key, duplicate.searchParams.get(key)!);
    expect(await prepare(duplicate)).toEqual({ ok: false, status: 400, error: "invalid_request" });
  }
  for (const [key, value] of [
    ["response_type", "token"],
    ["response_mode", "fragment"],
    ["code_challenge_method", "S256 "],
    ["request_uri", "https://other.example/params"],
    ["scope", "mcp:read mcp:read"],
    ["code_challenge", "short"],
    ["code_challenge_method", "plain"],
    ["scope", "mcp:action"],
    ["resource", issuer + "/mcp"],
    ["client_id", "unknown"],
    ["redirect_uri", redirect + "/"],
    ["state", "s".repeat(1025)],
  ] as const) {
    const changed = new URL(url);
    changed.searchParams.set(key, value);
    const result = await prepare(changed);
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(result).not.toHaveProperty("request");
  }
});
it("requires an interactive person and rechecks availability after client verification", async () => {
  const { prepare, url, context } = await proposal();
  for (const personId of [null, M("ci"), M("everyone"), M("missing")])
    expect(await prepare(url, { ...context, personId })).toEqual({
      ok: false,
      error: "person_required",
      status: 401,
    });
  for (const mode of ["disabled", "lockdown", "pause"] as const) {
    let reads = 0;
    const result = await prepare(url, {
      ...context,
      current: () => ({ graph, mode: ++reads === 1 ? "off" : mode }),
    });
    expect(result).toMatchObject({
      ok: false,
      status: mode === "disabled" ? 404 : mode === "lockdown" ? 503 : 423,
    });
  }
});

it("checks availability before method or identity", async () => {
  const { url, context } = await proposal();
  for (const [mode, status] of [
    ["disabled", 404],
    ["lockdown", 503],
    ["pause", 423],
    ["off", 405],
  ] as const) {
    const result = await prepareConsent(new Request(url, { method: "POST" }), {
      ...context,
      personId: null,
      current: () => ({ graph, mode }),
    });
    expect(result).toMatchObject({ ok: false, status });
  }
});
it("keeps refresh optional and binds authorization to the original installation", async () => {
  const { prepare, url, context } = await proposal(false);
  url.searchParams.delete("state");
  url.searchParams.set("response_mode", "query");
  expect(await prepare()).toMatchObject({ ok: true, request: { allowsRefresh: false, state: null } });
  const other = "https://other.example.org";
  const moved = new URL(url);
  moved.host = new URL(other).host;
  moved.searchParams.set("resource", readResource(other));
  expect(await prepare(moved, { ...context, issuer: other })).toMatchObject({
    ok: false,
    error: "invalid_client",
  });
  url.searchParams.set("scope", "mcp:read offline_access");
  expect(await prepare()).toMatchObject({ ok: false, error: "invalid_scope" });
  url.searchParams.set("state", "x".repeat(16384));
  expect(await prepare()).toMatchObject({ ok: false, status: 414 });
});
