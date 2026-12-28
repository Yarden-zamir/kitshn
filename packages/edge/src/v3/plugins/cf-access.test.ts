import { digest } from "../identity/session.ts";
import { describe, expect, it } from "vitest";
import { ACCESS_JWT_HEADER, cfAccessPlugin, verifyContentLogin } from "./cf-access.ts";
import { jwtSigner } from "./testkit.ts";

const TEAM = "team.example.com";
const ISSUER = `https://${TEAM}`;

async function setup() {
  const signer = await jwtSigner();
  const plugin = cfAccessPlugin({
    teamDomain: TEAM,
    audiences: ["admin-aud", "agent-aud"],
    passkeyAudiences: ["passkey-aud"],
    keys: signer.keys,
  });
  const verify = (token: string) =>
    plugin.verifier!.verify(
      new Request("https://kit.example.com/op/x", { headers: { [ACCESS_JWT_HEADER]: token } }),
    );
  return { ...signer, verify };
}

describe("cf-access", () => {
  it("proves a person by email, in lower case, without a passkey on a plain app", async () => {
    const { sign, verify } = await setup();
    const token = await sign({ email: "Ann@Example.com" }, ISSUER, "admin-aud");
    expect(await verify(token)).toEqual({
      login: digest(token),
      verifier: "person",
      externalId: "ann@example.com",
      passkeyApp: false,
      preview: false,
      issuedAt: expect.any(Number),
    });
  });

  it("proves a service token by its client id", async () => {
    const { sign, verify } = await setup();
    expect(await verify(await sign({ common_name: "abc.access", email: "" }, ISSUER, "agent-aud"))).toEqual({
      verifier: "token",
      externalId: "abc.access",
      passkeyApp: false,
      preview: false,
    });
  });

  it("K-1723: only the passkey app's AUD tag makes a passkey session, and only for a person", async () => {
    const { sign, verify } = await setup();
    expect(await verify(await sign({ email: "ann@example.com" }, ISSUER, "passkey-aud"))).toMatchObject({
      passkeyApp: true,
    });
    // `amr` does not count.
    expect(
      await verify(await sign({ email: "ann@example.com", amr: ["swk", "hwk"] }, ISSUER, "admin-aud")),
    ).toMatchObject({ passkeyApp: false });
    expect(await verify(await sign({ common_name: "abc.access" }, ISSUER, "passkey-aud"))).toMatchObject({
      verifier: "token",
      passkeyApp: false,
    });
  });

  it("refuses another audience, another issuer, a foreign key, no identity and no token", async () => {
    const { sign, verify } = await setup();
    const other = await jwtSigner();
    expect(await verify(await sign({ email: "a@b.c" }, ISSUER, "other-aud"))).toBeNull();
    expect(await verify(await sign({ email: "a@b.c" }, "https://evil.example.com", "admin-aud"))).toBeNull();
    expect(await verify(await other.sign({ email: "a@b.c" }, ISSUER, "admin-aud"))).toBeNull();
    expect(await verify(await sign({}, ISSUER, "admin-aud"))).toBeNull();
    expect(await verify("not-a-jwt")).toBeNull();
  });

  it("K-110: a content token from before the last sign-out counts as no token", async () => {
    const { keys, sign } = await jwtSigner();
    const token = await sign({ email: "ann@example.com" }, ISSUER, "login-aud");
    const login = (signedOutAt: number) =>
      verifyContentLogin([token], {
        teamDomain: TEAM,
        keys,
        audiences: { login: ["login-aud"], passkey: [] },
        access: null,
        signedOutAt,
      });
    expect(await login(0)).toMatchObject({ email: "ann@example.com", passkey: false });
    expect(await login(Date.now() + 60_000)).toBeNull();
  });

  it("rejects a passkey AUD tag that is also a plain login tag", async () => {
    const { keys } = await jwtSigner();
    expect(() =>
      cfAccessPlugin({ teamDomain: TEAM, audiences: ["a"], passkeyAudiences: ["a"], keys }),
    ).toThrow();
  });
});
