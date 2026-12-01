import { describe, expect, it } from "vitest";
import { cloudflareClient, type Api } from "./client.ts";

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
    const path = "/accounts/acct/cfd_tunnel/t1/configurations";
    expect(calls).toEqual([
      ["PUT", path, { config: { ingress: [...ingress, { service: "http_status:404" }] } }],
      ["PUT", path, { config: { ingress: [{ service: "http_status:404" }] } }],
    ]);
  });

  it("revokes the sessions of one Access app", async () => {
    const { calls, client } = recorder();
    await client.revokeSessions("app-1");
    expect(calls).toEqual([["POST", "/accounts/acct/access/apps/app-1/revoke_tokens", undefined]]);
  });
});
