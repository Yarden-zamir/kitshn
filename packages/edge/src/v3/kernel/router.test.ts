import { describe, expect, it } from "vitest";
import type { VerifiedIdentity } from "../plugins/contract.ts";
import { routeKernel, type Verify } from "./router.ts";

const ana: VerifiedIdentity = {
  verifier: "person",
  externalId: "ana@example.com",
  passkeyApp: true,
  preview: false,
};
const repo: VerifiedIdentity = {
  verifier: "repo",
  externalId: "acme/shop",
  passkeyApp: false,
  preview: false,
};

/** Routes `request` with a verifier that proves `identity`, and says whether the Durable Object got it. */
async function route(request: Request, identity: VerifiedIdentity | null = ana) {
  let forwarded = false;
  const scopes: string[] = [];
  const verify: Verify = async (_request, scope = "any") => {
    scopes.push(scope);
    return identity;
  };
  const response = await routeKernel(
    request,
    {
      async fetch() {
        forwarded = true;
        return Response.json({ ok: true });
      },
    },
    verify,
  );
  return { status: response?.status, forwarded, scopes };
}

const post = (path: string, headers: Record<string, string> = {}, body: BodyInit | null = "{}") =>
  new Request(`https://kit.example.com${path}`, { method: "POST", headers, body });

describe("the CSRF guard of kernel writes (C1)", () => {
  const writes = ["/op/card.set_data", "/op/passkey/card.delete", "/mcp", "/api/sessions/sign-out-all"];

  it("refuses a write from another site, also a sibling host of the same zone, before it verifies anyone", async () => {
    const json = { "content-type": "application/json" };
    for (const path of writes)
      for (const headers of [
        { ...json, origin: "https://app.example.com" },
        { ...json, origin: "https://evil.test" },
        { ...json, "sec-fetch-site": "same-site" },
        { ...json, "sec-fetch-site": "cross-site" },
        { ...json, origin: "https://kit.example.com", "sec-fetch-site": "same-site" },
      ])
        expect(await route(post(path, headers)), `${path} ${JSON.stringify(headers)}`).toEqual({
          status: 403,
          forwarded: false,
          scopes: [],
        });
  });

  it("refuses a WebSocket of the map from another site", async () => {
    const socket = (origin: string) =>
      new Request("https://kit.example.com/ws", { headers: { upgrade: "websocket", origin } });
    expect((await route(socket("https://app.example.com"))).status).toBe(403);
    expect(await route(socket("https://kit.example.com"))).toMatchObject({ forwarded: true });
  });

  it("takes a browser write only as JSON or bytes, or with no body type", async () => {
    const browser = { origin: "https://kit.example.com", "sec-fetch-site": "same-origin" };
    for (const path of ["/op/card.set_data", "/mcp"]) {
      for (const type of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
      ])
        expect((await route(post(path, { ...browser, "content-type": type }))).status, type).toBe(415);
      expect(await route(post(path, { ...browser, "content-type": "application/json" }))).toMatchObject({
        forwarded: true,
      });
    }
    expect(
      await route(post("/op/release.upload", { ...browser, "content-type": "application/octet-stream" })),
    ).toMatchObject({ forwarded: true });
    expect(
      await route(new Request("https://kit.example.com/api/push", { method: "DELETE", headers: browser })),
    ).toMatchObject({ forwarded: true });
    // Only a browser sends `Origin` or `Sec-Fetch-Site`: a CLI, a daemon or curl may send any type.
    expect(await route(post("/op/card.set_data", { "content-type": "text/plain" }))).toMatchObject({
      forwarded: true,
    });
  });

  it("requires the CLI passkey form origin to match even when Sec-Fetch-Site says same-origin", async () => {
    const form = (origin: string) =>
      post(
        "/op/passkey/cli?code=abc",
        { origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
        "csrf=x",
      );
    expect(await route(form("null"))).toEqual({ status: 403, forwarded: false, scopes: [] });
    expect(await route(form("https://kit.example.com"))).toMatchObject({ forwarded: true });
  });

  it("leaves reads outside the write guard", async () => {
    const read = new Request("https://kit.example.com/api/state", {
      headers: { origin: "https://app.example.com", "sec-fetch-site": "same-site" },
    });
    expect(await route(read)).toMatchObject({ forwarded: true });
  });
});

describe("/deploy/op takes a GitHub Actions OIDC token only (H2)", () => {
  it("verifies with the deploy scope and refuses a person even when a verifier proves one", async () => {
    const path = "/deploy/op/deploy.ensure_card";
    expect(await route(post(path, { "content-type": "application/json" }), repo)).toEqual({
      status: 200,
      forwarded: true,
      scopes: ["deploy"],
    });
    expect(await route(post(path, { "content-type": "application/json" }), ana)).toEqual({
      status: 403,
      forwarded: false,
      scopes: ["deploy"],
    });
    expect((await route(post("/op/card.set_data"), ana)).scopes).toEqual(["any"]);
  });
});
