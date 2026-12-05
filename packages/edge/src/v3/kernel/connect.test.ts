import type { CardId, Graph } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import type { Exposure } from "../../../../daemon/src/v3/protocol.ts";
import { acceptExposures } from "./connect.ts";
import { parseExtraZones, zoneIdForHost } from "./hosts.ts";

const id = (text: string) => text as CardId;
/** `acceptExposures` reads only the place of each card. */
const graph = {
  cards: new Map([
    ["app", { placeId: "vps" }],
    ["web", { placeId: "vps" }],
  ]),
} as unknown as Graph;
const tunnel = (cardId: string, hostname: string): Exposure => ({
  kind: "tunnel",
  cardId: id(cardId),
  hostname,
  service: { kind: "port", port: 3000 },
});
const rules = {
  zone: "Example.com",
  reserved: new Set(["KIT.example.com"]),
  claimed: new Map([["taken.example.com", id("other")]]),
};

describe("acceptExposures", () => {
  it("compares hostnames in lowercase and takes each hostname once, also on the same card", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("web", "Web.example.com"),
        tunnel("app", "app.example.com"),
        tunnel("app", "APP.example.com"),
        tunnel("app", "Taken.Example.com"),
        tunnel("app", "kit.example.com"),
      ],
      rules,
    );
    expect(accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "app app.example.com",
      "web web.example.com",
    ]);
    expect(dropped).toEqual([
      { cardId: "app", hostname: "app.example.com", reason: "app.example.com is in the report twice" },
      {
        cardId: "app",
        hostname: "taken.example.com",
        reason: "taken.example.com belongs to the card other",
      },
      { cardId: "app", hostname: "kit.example.com", reason: "kit.example.com is a host of kitshn itself" },
    ]);
  });

  it("allows apex and subdomains of extra zones from KITSHN_ZONES while rejecting bare primary zone", () => {
    const { accepted, dropped } = acceptExposures(
      graph,
      id("vps"),
      [
        tunnel("app", "onion-climbers.com"),
        tunnel("web", "sub.onion-climbers.com"),
        tunnel("app", "example.com"),
        tunnel("app", "evil.org"),
      ],
      { ...rules, extraZones: ["onion-climbers.com"] },
    );
    expect(accepted.map((each) => `${each.cardId} ${each.hostname}`)).toEqual([
      "app onion-climbers.com",
      "web sub.onion-climbers.com",
    ]);
    expect(dropped.map((each) => each.reason)).toEqual([
      "example.com is not inside example.com",
      "evil.org is not inside example.com",
    ]);
  });
});

describe("parseExtraZones and zoneIdForHost", () => {
  it("parses valid KITSHN_ZONES JSON, skips primary zone, and falls back to empty on invalid input", () => {
    expect(
      parseExtraZones(
        "Example.com",
        '{"example.com":"z-dup","onion-climbers.com":"z-oc","kitshn.com":"z-k"}',
      ),
    ).toEqual([
      { name: "onion-climbers.com", id: "z-oc" },
      { name: "kitshn.com", id: "z-k" },
    ]);
    expect(parseExtraZones("example.com", "not-json")).toEqual([]);
    expect(parseExtraZones("example.com", '["onion-climbers.com"]')).toEqual([]);
    expect(parseExtraZones("example.com", '{"onion-climbers.com":""}')).toEqual([]);
  });

  it("matches longest extra zone first and falls back to primary zone id", () => {
    const extra = [
      { name: "onion-climbers.com", id: "z-oc" },
      { name: "eu.onion-climbers.com", id: "z-oc-eu" },
    ];
    expect(zoneIdForHost("onion-climbers.com", "z-main", extra)).toBe("z-oc");
    expect(zoneIdForHost("sub.eu.onion-climbers.com", "z-main", extra)).toBe("z-oc-eu");
    expect(zoneIdForHost("app.example.com", "z-main", extra)).toBe("z-main");
  });
});
