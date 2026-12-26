import { expect, it } from "vitest";
import { answerUrl, readAuthorization } from "./authorization.ts";
import { registerClient } from "./registration.ts";
import { registrationKey } from "./tokens.ts";

const issuer = "https://kit.example.com";
const key = await registrationKey("master");
const registered = async (redirect_uris: string[]) => {
  const body = {
    client_name: "Lunch helper",
    redirect_uris,
    grant_types: ["authorization_code", "refresh_token"],
  };
  return (await (await registerClient(body, issuer, key)).json<{ client_id: string }>()).client_id;
};
const clientId = await registered([
  "https://app.example/back?from=1",
  "http://127.0.0.1/cb",
  "http://localhost/cb",
]);
const fields = {
  response_type: "code",
  client_id: clientId,
  redirect_uri: "https://app.example/back?from=1",
  code_challenge: "c".repeat(43),
  code_challenge_method: "S256",
  resource: issuer + "/oauth/mcp",
  state: "s t&=",
};
const read = (changes: Record<string, string | null> = {}, more = "") => {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...fields, ...changes }))
    if (value !== null) query.set(name, value);
  return readAuthorization(`${issuer}/oauth/authorize?${query.toString()}${more}`, issuer, key);
};

it("reads what an app asks for, and takes older clients that name no resource", async () => {
  const request = {
    clientId,
    clientName: "Lunch helper",
    allowsRefresh: true,
    redirectUri: fields.redirect_uri,
    state: fields.state,
    challenge: fields.code_challenge,
  };
  expect(await read()).toEqual({ ok: true, request });
  expect(await read({ resource: null, scope: "openid mcp offline_access" })).toEqual({ ok: true, request });
  expect(await read({ resource: "HTTPS://KIT.example.com/oauth/mcp" })).toEqual({ ok: true, request });
  expect(await read({ state: null })).toEqual({ ok: true, request: { ...request, state: null } });
});

it("takes the exact address that the app registered, with another port only on this computer", async () => {
  for (const redirect_uri of ["http://127.0.0.1:52001/cb", "http://localhost:9/cb"])
    expect(await read({ redirect_uri })).toMatchObject({ ok: true, request: { redirectUri: redirect_uri } });
  for (const redirect_uri of [
    "https://app.example/back",
    "https://app.example:8443/back?from=1",
    "https://app.example.evil.example/back?from=1",
    "http://127.0.0.1:52001/other",
    "http://127.0.0.2/cb",
    "http://localhost.evil.example/cb",
    "http://localhost@evil.example/cb",
    "javascript:alert(1)",
    "",
  ])
    expect(await read({ redirect_uri }), redirect_uri).toMatchObject({ ok: false });
});

it("says in words what is wrong, and never sends the browser away for it", async () => {
  for (const [changes, more] of [
    [{ client_id: clientId.slice(0, -1) + (clientId.endsWith("A") ? "B" : "A") }],
    [{ client_id: null }],
    [{ response_type: "token" }],
    [{ response_mode: "fragment" }],
    [{ code_challenge_method: "plain" }],
    [{ code_challenge: null }],
    [{ resource: "https://other.example/oauth/mcp" }],
    [{ resource: issuer + "/oauth/mcp#x" }],
    [{ state: "a\nb" }],
    [{}, "&client_id=again"],
    [{}, "&x=" + "a".repeat(17_000)],
  ] as [Record<string, string | null>, string?][]) {
    const answer = await read(changes, more);
    expect(answer, JSON.stringify(changes)).toEqual({ ok: false, message: expect.any(String) });
    expect(JSON.stringify(answer)).not.toContain("app.example");
  }
});

it("names itself in every answer, also in a refusal", () => {
  const to = { redirectUri: fields.redirect_uri, state: fields.state };
  const yes = new URL(answerUrl(to, issuer, { code: "abc" }));
  expect(Object.fromEntries(yes.searchParams)).toEqual({
    from: "1",
    code: "abc",
    state: "s t&=",
    iss: issuer,
  });
  const no = new URL(answerUrl({ ...to, state: null }, issuer, { error: "access_denied" }));
  expect(Object.fromEntries(no.searchParams)).toEqual({ from: "1", error: "access_denied", iss: issuer });
});
