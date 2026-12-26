import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { MCP_ACCESS_PATHS, mcpRoute } from "../src/v3/shared/mcp-paths.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

const settings: V3Env = {
  ...(env as unknown as V3Env),
  KITSHN_OLD_HOST: "old.example.com",
  ASSETS: { fetch: async () => new Response("map") } as unknown as Fetcher,
};
const discovery = "/.well-known/oauth-protected-resource/oauth/mcp";

it.each(["kit.example.com", "kitshn.sample-team.workers.dev"])(
  "keeps native endpoints and ambiguous descendants off the map on %s",
  async (host) => {
    const installation = { ...settings, KITSHN_HOST: host };
    const exact = [...MCP_ACCESS_PATHS, discovery];
    for (const path of exact) expect(mcpRoute(path)).toBe(path);
    const closed = [
      ...exact.flatMap((path) => [path + "/", path + "/child"]),
      "/OAuth/MCP",
      "//oauth//register",
      "/%6fauth/token",
      "/oauth%2frevoke",
      "/oauth/mcp%252fchild",
      "/oauth/token%5Cchild",
      "/oauth/token;parameter",
      "/oauth;param/mcp",
      "/oauth/%252e/mcp",
      "/x/%252e%252e/oauth/mcp",
      "/%25%36fauth/mcp",
      "/oauth/mcp/%252e%252e/",
      "/oauth/token%zz",
      "/.well-known/OAUTH-authorization-server/child",
    ];
    for (const path of closed) expect(mcpRoute(path), path).toBe("reserved");
    for (const path of [...exact, ...closed]) {
      for (const method of ["GET", "POST", "OPTIONS"]) {
        const response = await worker.fetch(
          new Request(`https://${host}${path}?resource=test`, { method }),
          installation,
        );
        expect(response.status, path).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await response.text()).toBe("");
      }
    }
  },
);

it("preserves map assets, login, unrelated discovery and the previous admin host", async () => {
  for (const path of [
    "/",

    "/.well-known/openid-configuration",
    "/oauth/tokenizer",
    "/.well-known/oauth-protected-resource-other",
    "/.well-known/oauth-protected-resource.json",
  ]) {
    const response = await worker.fetch(new Request("https://kit.example.com" + path), settings);
    expect(await response.text()).toBe("map");
  }
  // Where an app sends a person needs a login, also when Access lets a request through.
  const sent = await worker.fetch(
    new Request("https://kit.example.com/oauth/authorize?client_id=x"),
    settings,
  );
  expect(sent.status).toBe(401);
  const old = await worker.fetch(new Request("https://old.example.com/oauth/mcp"), settings);
  expect(await old.text()).toBe("map");
});

it("leaves Site paths to the Site", async () => {
  const publicHost = vi.fn(async () => ({ kind: "private" }));
  const content = vi.fn(async () => ({ kind: "private" }));
  const site = {
    ...settings,
    KITSHN: { getByName: () => ({ publicHost, content }) } as unknown as V3Env["KITSHN"],
  };
  const response = await worker.fetch(new Request("https://site.example.com/oauth/token"), site);
  expect(response.status).toBe(403);
  expect(publicHost).toHaveBeenCalledWith("site.example.com");
  expect(content).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/oauth/token" }), null, null);
});

it("keeps legacy MCP and ops behind their existing verifier", async () => {
  stubAccessCerts();
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  for (const path of ["/mcp", "/op/state.read"]) {
    const call = (signed: boolean) =>
      worker.fetch(
        new Request("https://kit.example.com" + path, {
          method: "POST",
          headers: signed ? { "cf-access-jwt-assertion": token } : {},
          body: JSON.stringify(
            path === "/mcp" ? { jsonrpc: "2.0", id: 1, method: "tools/list" } : { _passive: true },
          ),
        }),
        settings,
      );
    expect((await call(false)).status).toBe(401);
    expect((await call(true)).status).toBe(403);
  }
});
