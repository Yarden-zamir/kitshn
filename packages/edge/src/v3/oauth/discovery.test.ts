import { expect, it } from "vitest";
import { discovery, isAppResource } from "./discovery.ts";

const issuer = "https://kit.example.com";
const root = "/.well-known/oauth-protected-resource";

it("leads from the resource to the sign-in, with one neutral scope", async () => {
  for (const path of [root, root + "/oauth/mcp"])
    expect(await discovery(path, issuer).json()).toEqual({
      resource: issuer + "/oauth/mcp",
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    });
  expect(await discovery("/.well-known/oauth-authorization-server", issuer).json()).toEqual({
    issuer,
    authorization_endpoint: issuer + "/oauth/authorize",
    registration_endpoint: issuer + "/oauth/register",
    token_endpoint: issuer + "/oauth/token",
    revocation_endpoint: issuer + "/oauth/revoke",
    authorization_response_iss_parameter_supported: true,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mcp"],
  });
});

it("knows its own resource only", () => {
  for (const own of [null, issuer + "/oauth/mcp", "https://KIT.EXAMPLE.COM/oauth/mcp"])
    expect(isAppResource(own, issuer)).toBe(true);
  for (const other of [
    "",
    "nothing",
    issuer,
    issuer + "/oauth/mcp/",
    issuer + "/mcp",
    "http://kit.example.com/oauth/mcp",
  ])
    expect(isAppResource(other, issuer), other).toBe(false);
});
