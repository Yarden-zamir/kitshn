import {
  buildGraph,
  placeGrantTable,
  type Card,
  type CardId,
  type DaemonGrants,
  type MemberId,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from "jose";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { AccessTable, GrantTable, verifyVisitor } from "./grants.ts";
import { CardGrants } from "./protocol.ts";
import { C } from "./testkit.ts";

const M = (id: string) => id as MemberId;
const row = (externalId: string, level: "view" | "use" | "control", needsPasskey = false) => ({
  leafId: M(externalId.split("@")[0]!),
  verifier: "person" as const,
  externalId,
  level,
  needsPasskey,
});
const table = (cardId: string, rows: DaemonGrants["rows"], isPublic = false): DaemonGrants => ({
  cardId: C(cardId),
  public: isPublic,
  rows,
});
const person = (externalId: string, passkey = false) => ({
  verifier: "person" as const,
  externalId,
  passkey,
});

describe("grant table (K-706)", () => {
  it("answers check by level, passkey and public view, and refuses unknown cards", () => {
    const grants = new GrantTable();
    grants.replace(
      [table("app", [row("ann@x.io", "use"), row("bob@x.io", "control", true)]), table("site", [], true)],
      "h1",
    );
    expect(grants.check(C("app"), person("ann@x.io"), "use").allowed).toBe(true);
    expect(grants.check(C("app"), person("ann@x.io"), "control").allowed).toBe(false);
    expect(grants.check(C("app"), person("bob@x.io"), "control").allowed).toBe(false);
    expect(grants.check(C("app"), person("bob@x.io", true), "control").allowed).toBe(true);
    expect(
      grants.check(C("app"), { verifier: "token", externalId: "ann@x.io", passkey: false }, "view").allowed,
    ).toBe(false);
    expect(grants.check(C("site"), null, "view").allowed).toBe(true);
    expect(grants.check(C("site"), null, "use").allowed).toBe(false);
    expect(grants.check(C("gone"), person("ann@x.io"), "view").allowed).toBe(false);
  });

  it("tells listeners only the cards whose grants changed", () => {
    const grants = new GrantTable();
    grants.replace([table("a", [row("ann@x.io", "use")]), table("b", [])], "h1");
    const heard: CardId[][] = [];
    grants.onChange((changed) => heard.push([...changed]));
    grants.replace([table("a", [row("ann@x.io", "use")]), table("c", [])], "h2");
    grants.replace([table("a", [row("ann@x.io", "use")]), table("c", [])], "h3");
    expect(heard).toEqual([[C("b"), C("c")]]);
    expect(grants.hash).toBe("h3");
  });

  it("decodes the table that placeGrantTable in @kitshn/core computes", () => {
    const graph = buildGraph({
      rooms: [{ id: "lab" as RoomId, parentRoomId: null, name: "Lab" }],
      cards: [
        {
          id: C("mac"),
          placeId: null,
          roomId: "lab" as RoomId,
          name: "mac",
          icon: null,
          notes: "",
          capabilities: { place: { version: 1, config: {}, grantedBy: null } },
          links: [],
          tags: [],
        },
        {
          id: C("app"),
          placeId: C("mac"),
          roomId: "lab" as RoomId,
          name: "app",
          icon: null,
          notes: "",
          capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
          links: [],
          tags: [],
        },
      ] satisfies Card[],
      members: [{ kind: "leaf", id: M("ann"), name: "Ann", verifier: "person", externalId: "ann@x.io" }],
      wires: [
        {
          id: "w1" as WireId,
          targetKind: "room",
          targetId: "lab" as RoomId,
          who: M("ann"),
          level: "use",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      ],
    });
    const tables = [...placeGrantTable(graph, C("mac"), 0).values()];
    const decoded = tables.map((entry) =>
      Schema.decodeUnknownSync(CardGrants)(JSON.parse(JSON.stringify(entry))),
    );
    const grants = new GrantTable();
    grants.replace(decoded, "h");
    expect(grants.check(C("app"), person("ann@x.io"), "use").allowed).toBe(true);
    expect(grants.check(C("app"), person("ann@x.io"), "control").allowed).toBe(false);
  });
});

describe("visitor check from the Access token", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const access = new AccessTable();
  access.replace("team.cloudflareaccess.com", [
    {
      cardId: C("app"),
      audiences: [
        { aud: "aud-app", passkey: false },
        { aud: "aud-passkey", passkey: true },
      ],
    },
  ]);
  const sign = (claims: Record<string, unknown>, aud: string, issuer = "https://team.cloudflareaccess.com") =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(issuer)
      .setAudience(aud)
      .setExpirationTime("5m")
      .sign(privateKey);
  const verify = async (token: string) =>
    verifyVisitor(access, C("app"), { "Cf-Access-Jwt-Assertion": token }, () => jwks);

  it("reads a person, a passkey login and a service token", async () => {
    expect(await verify(await sign({ email: "Ann@X.io" }, "aud-app"))).toEqual(person("ann@x.io"));
    expect(await verify(await sign({ email: "ann@x.io" }, "aud-passkey"))).toEqual(person("ann@x.io", true));
    expect(await verify(await sign({ common_name: "client-1" }, "aud-app"))).toEqual({
      verifier: "token",
      externalId: "client-1",
      passkey: false,
    });
  });

  it("refuses a token of another application or issuer, and a missing token", async () => {
    expect(await verify(await sign({ email: "ann@x.io" }, "aud-other"))).toBeNull();
    expect(await verify(await sign({ email: "ann@x.io" }, "aud-app", "https://evil.example"))).toBeNull();
    expect(await verifyVisitor(access, C("app"), {}, () => jwks)).toBeNull();
    expect(
      await verifyVisitor(access, C("other"), { "cf-access-jwt-assertion": "x" }, () => jwks),
    ).toBeNull();
  });
});
