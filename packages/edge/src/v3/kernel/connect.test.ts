import type { CardId, Graph } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import type { Exposure } from "../../../../daemon/src/v3/protocol.ts";
import { acceptExposures } from "./connect.ts";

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
      "app.example.com is in the report twice",
      "taken.example.com belongs to the card other",
      "kit.example.com is a host of kitshn itself",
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
    expect(dropped).toEqual(["example.com is not inside example.com", "evil.org is not inside example.com"]);
  });
});
