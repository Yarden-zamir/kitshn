import { describe, expect, it } from "vitest";
import { registerClient, registeredClient } from "./registration.ts";

const issuer = "https://cloud.example";
const redirect_uris = [
  "https://app.example/cb?from=%2F",
  "http://127.0.0.1:9876/cb",
  "http://[::1]:8080/cb",
  "http://localhost:3000/cb",
];
const generate = () =>
  crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]) as Promise<CryptoKey>;
const key = await generate();

const post = (body: object | null) => registerClient(body, issuer, key);

async function issue() {
  const metadata = {
    client_name: "Reader 🍏",
    redirect_uris,
    scope: "mcp",
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
  const response = await post({
    ...metadata,
    code_challenge_method: "S256",
    logo_uri: "https://unused.invalid/private",
  });
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const body = await response.json<{ client_id: string }>();
  expect(body).toEqual({ ...metadata, client_id: expect.stringMatching(/^dcr1\.[\w-]+\.[\w-]{22}$/) });
  return body.client_id;
}

describe("stateless MCP registration", () => {
  it("issues distinct public IDs and recovers exact callback strings", async () => {
    const id = await issue();
    expect(await issue()).not.toBe(id);
    expect(await registeredClient(id, issuer, key)).toEqual({
      name: "Reader 🍏",
      allowsRefresh: true,
      redirectUris: redirect_uris,
    });
  });

  it("refuses tampering, other installations, key changes and metadata URLs", async () => {
    const id = await issue();
    expect(await registeredClient(id, "https://other.example", key)).toBeNull();
    expect(await registeredClient(id, issuer, await generate())).toBeNull();
    for (const bad of [
      "https://app.invalid/client.json",
      "",
      id + "=",
      "dcr2" + id.slice(4),
      id.slice(0, 5) + "X" + id.slice(6),
      id.slice(0, -1) + (id.endsWith("A") ? "B" : "A"),
    ])
      expect(await registeredClient(bad, issuer, key)).toBeNull();
  });

  it("defaults to a public client with the code flow", async () => {
    const result = await post({ redirect_uris });
    expect(await result.json()).toMatchObject({
      scope: "mcp",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
  });

  it.each(
    [
      [],
      null,
      ["/relative"],
      ["https://bad.example/#"],
      ["https://app.example/cb?code=old"],
      [redirect_uris[0], redirect_uris[0]],
      Array.from({ length: 6 }, (_, i) => "https://app.example/cb" + i),
      ["https://user:password@app.example"],
      ["https://@app.example"],
      ["http://localhost.example:3000"],
      ["http://localhost:3000@app.example"],
      ["http://127.0.0.1.example"],
      ["http://app.example"],
      ["javascript:alert(1)"],
      ["https://bad.example/\n"],
      ["https://bad.example/%xx"],
      [redirect_uris[0], 42],
    ].map((uris) => ({ uris })),
  )("rejects invalid callback lists $uris", async ({ uris }) => {
    const response = await post({ redirect_uris: uris });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_redirect_uri" });
  });

  it.each([
    { grant_types: ["implicit"] },
    { grant_types: ["authorization_code", "authorization_code"] },
    { response_types: ["token"] },
    { code_challenge_method: "plain" },
    { token_endpoint_auth_method: "client_secret_basic" },
    { client_secret: "private" },
    { client_id: "https://unused.invalid" },
    { client_name: "\u202eapp" },
    { client_name: null },
    { client_name: "a".repeat(129) },
    { redirect_uris: ["https://app.example/" + "a".repeat(1600)] },
  ])("rejects unsupported metadata %# without echoing it", async (fields) => {
    const response = await post({ redirect_uris, ...fields });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_client_metadata" });
  });

  it("refuses what is no object", async () => {
    for (const invalid of [null, []]) expect((await post(invalid)).status).toBe(400);
  });
});

it("keeps registration without refresh permission distinct", async () => {
  const res = await post({ redirect_uris });
  const { client_id } = await res.json<{ client_id: string }>();
  expect(await registeredClient(client_id, issuer, key)).toMatchObject({ allowsRefresh: false });
});

it("answers with its own scope, whatever the app asks for, because the Wires decide", async () => {
  for (const scope of ["mcp", "openid profile", "offline_access everything", ""]) {
    const res = await post({ redirect_uris, scope });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ scope: "mcp" });
  }
});
it("rejects callbacks to the issuing origin", async () => {
  for (const uri of [issuer + "/callback", "https://CLOUD.example:443/callback"])
    expect((await post({ redirect_uris: [uri] })).status).toBe(400);
});
