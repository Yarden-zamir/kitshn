import { describe, expect, it, vi } from "vitest";
import { cloudflareClient, tokenApi, type Api } from "./client.ts";
import { CfApiError } from "./engine.ts";

function recorder() {
  const calls: Array<[string, string, unknown]> = [];
  const api: Api = async <T>(method: string, path: string, body?: unknown) => {
    calls.push([method, path, body]);
    return { id: "new-id", aud: "new-aud" } as T;
  };
  return { calls, client: cloudflareClient(api, "acct") };
}

describe("cloudflareClient", () => {
  it("creates and replaces zone objects without sending the zone id in the body", async () => {
    const { calls, client } = recorder();
    const body = {
      zoneId: "z1",
      type: "CNAME",
      name: "a.example.com",
      content: "t.cfargotunnel.com",
      proxied: true,
      comment: "kitshn",
    } as const;
    await client.put({ kind: "dns", key: "a.example.com", body }, null);
    await client.put({ kind: "dns", key: "a.example.com", body }, "rec-1");
    await client.remove("dns", "rec-1", body);
    const { zoneId: _, ...record } = body;
    expect(calls).toEqual([
      ["POST", "/zones/z1/dns_records", record],
      ["PUT", "/zones/z1/dns_records/rec-1", record],
      ["DELETE", "/zones/z1/dns_records/rec-1", undefined],
    ]);
  });

  it("writes the whole tunnel ingress with the catch-all, and a removal leaves only the catch-all", async () => {
    const { calls, client } = recorder();
    const ingress = [{ hostname: "a.example.com", service: "http://localhost:1" }];
    expect(
      await client.put({ kind: "tunnel_ingress", key: "t1", body: { tunnelId: "t1", ingress } }, null),
    ).toEqual({
      id: "t1",
      aud: "",
    });
    await client.remove("tunnel_ingress", "t1", null);
    await client.readTunnel("t1");
    const path = "/accounts/acct/cfd_tunnel/t1/configurations";
    expect(calls).toEqual([
      ["PUT", path, { config: { ingress: [...ingress, { service: "http_status:404" }] } }],
      ["PUT", path, { config: { ingress: [{ service: "http_status:404" }] } }],
      ["GET", path, undefined],
    ]);
  });

  it("lists an application for all Workers, which has no domain at Cloudflare", async () => {
    const all = { id: "all", name: "Everything", aud: "x", destinations: [{ type: "all_workers" }] };
    const client = cloudflareClient(async <T>() => [all] as T, "acct");
    expect(await client.listAccessApps()).toEqual([{ ...all, domain: "" }]);
  });

  it("revokes the sessions of one Access app", async () => {
    const { calls, client } = recorder();
    await client.revokeSessions("app-1");
    expect(calls).toEqual([["POST", "/accounts/acct/access/apps/app-1/revoke_tokens", undefined]]);
  });

  it("adopts an existing kitshn-commented DNS record on Cloudflare 81053 and refuses non-kitshn records", async () => {
    const calls: Array<[string, string, unknown]> = [];
    let existing: Array<{ id: string; type: string; comment?: string | null }> = [
      { id: "mx-1", type: "MX", comment: null },
      { id: "dns-v2", type: "CNAME", comment: "kitshn live site" },
    ];
    const api: Api = async <T>(method: string, path: string, body?: unknown) => {
      calls.push([method, path, body]);
      if (method === "POST")
        throw new CfApiError(400, "POST /zones/z1/dns_records failed (400): 81053: record already exists.");
      if (method === "GET") return existing as T;
      return { id: "dns-v2" } as T;
    };
    const client = cloudflareClient(api, "acct");
    const body = {
      zoneId: "z1",
      type: "CNAME",
      name: "onion-climbers.com",
      content: "t.cfargotunnel.com",
      proxied: true,
      comment: "kitshn",
    } as const;
    expect(await client.put({ kind: "dns", key: "onion-climbers.com", body }, null)).toEqual({
      id: "dns-v2",
      aud: "",
    });
    const { zoneId: _, ...record } = body;
    expect(calls).toEqual([
      ["POST", "/zones/z1/dns_records", record],
      ["GET", "/zones/z1/dns_records?name=onion-climbers.com", undefined],
      ["PUT", "/zones/z1/dns_records/dns-v2", record],
    ]);

    existing = [{ id: "manual-1", type: "CNAME", comment: "kitshn-like-not-ours" }];
    await expect(client.put({ kind: "dns", key: "onion-climbers.com", body }, null)).rejects.toThrow("81053");

    // 81057 (identical AAAA record already exists) also adopts an exact "kitshn" comment.
    existing = [{ id: "aaaa-1", type: "AAAA", comment: "kitshn" }];
    const api81057: Api = async <T>(method: string, _path: string, _body?: unknown) => {
      if (method === "POST")
        throw new CfApiError(400, "POST /zones/z1/dns_records failed (400): 81057: Record already exists.");
      if (method === "GET") return existing as T;
      return { id: "aaaa-1" } as T;
    };
    const aaaa = {
      zoneId: "z1",
      type: "AAAA",
      name: "files.example.com",
      content: "100::",
      proxied: true,
      comment: "kitshn",
    } as const;
    expect(
      await cloudflareClient(api81057, "acct").put(
        { kind: "dns", key: "files.example.com", body: aaaa },
        null,
      ),
    ).toEqual({
      id: "aaaa-1",
      aud: "",
    });

    // 81058 (an identical record already exists) adopts the same way.
    const api81058: Api = async <T>(method: string, _path: string, _body?: unknown) => {
      if (method === "POST")
        throw new CfApiError(
          400,
          "POST /zones/z1/dns_records failed (400): 81058: An identical record already exists.",
        );
      if (method === "GET") return existing as T;
      return { id: "aaaa-1" } as T;
    };
    expect(
      await cloudflareClient(api81058, "acct").put(
        { kind: "dns", key: "files.example.com", body: aaaa },
        null,
      ),
    ).toEqual({ id: "aaaa-1", aud: "" });
  });

  it("replaces a reusable Access policy in place and lists the policies of the account (K-1723)", async () => {
    const { calls, client } = recorder();
    const body = {
      name: "kitshn fresh passkey",
      decision: "allow",
      include: [{ email: { email: "a@example.com" } }],
      require: [],
      exclude: [],
    } as const;
    await client.put({ kind: "access_policy", key: body.name, body }, "policy-1");
    await client.listAccessPolicies();
    expect(calls).toEqual([
      ["PUT", "/accounts/acct/access/policies/policy-1", body],
      ["GET", "/accounts/acct/access/policies?per_page=1000", undefined],
    ]);
  });
});

it("reports an interrupted response as unknown even after receiving headers", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.error(new Error("connection lost"));
    },
  });
  vi.stubGlobal("fetch", async () => new Response(stream, { status: 403 }));
  try {
    await expect(tokenApi("test")("POST", "/example")).rejects.toMatchObject({
      name: "CfApiError",
      status: 0,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
