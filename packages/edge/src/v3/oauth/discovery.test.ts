import { describe, expect, it } from "vitest";
import { discovery, readResource, resourceMetadataUrl } from "./discovery.ts";

const root = "/.well-known/oauth-protected-resource";
const specific = root + "/oauth/mcp";
const server = "/.well-known/oauth-authorization-server";
const paths = [root, specific, server];

describe.each(["https://kitshn.example.com", "https://kitshn.example.workers.dev"])("%s", (issuer) => {
  function request(path: string, method = "GET") {
    return discovery(new Request(issuer + path, { method }), issuer);
  }

  it("links both resource documents to the same read-only resource and issuer", async () => {
    expect(readResource(issuer)).toBe(issuer + "/oauth/mcp");
    expect(resourceMetadataUrl(issuer)).toBe(issuer + specific);
    for (const path of [specific, root]) {
      expect(await request(path).json()).toEqual({
        resource: issuer + "/oauth/mcp",
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:read"],
      });
    }
  });

  it("advertises public client registration, issuer identification and S256 only", async () => {
    expect(await request(server).json()).toEqual({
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
      scopes_supported: ["mcp:read"],
    });
  });

  it.each(paths)("supports browser discovery without credentials at %s", (path) => {
    const get = request(path);
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("application/json");
    const head = request(path, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect([...head.headers]).toEqual([...get.headers]);
    const options = request(path, "OPTIONS");
    expect(options.status).toBe(204);
    expect(options.body).toBeNull();
    expect(options.headers.get("access-control-allow-headers")).toContain("MCP-Protocol-Version");
    expect(options.headers.get("access-control-allow-methods")).toBe("GET, HEAD, OPTIONS");
    for (const response of [get, head, options]) {
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.has("access-control-allow-credentials")).toBe(false);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const post = request(path, "POST");
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });

  it("rejects other origins, queries, aliases and non-discovery endpoints", () => {
    for (const path of paths) {
      expect(discovery(new Request("https://other.example" + path), issuer).status).toBe(404);
      for (const suffix of ["?", "?a=1", "/", "/extra"]) {
        const miss = request(path + suffix);
        expect(miss.status).toBe(404);
        expect(miss.headers.get("x-content-type-options")).toBe("nosniff");
        expect(miss.headers.get("cache-control")).toBe("no-store");
      }
    }
    for (const path of [
      root + "/oauth%2Fmcp",
      root + "//oauth/mcp",
      server.toUpperCase(),
      "/oauth/mcp",
      "/oauth/token",
      "/mcp",
    ]) {
      expect(request(path).status).toBe(404);
      expect(request(path, "OPTIONS").status).toBe(404);
    }
  });
});
