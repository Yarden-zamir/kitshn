// @vitest-environment node
import type { CardId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { MAP_ROUTE, VIEW_IDS, hashOfRoute, routeOfHash } from "./views.ts";

describe("view routes", () => {
  it("reads each view and the card of Activity from the hash", () => {
    expect(routeOfHash("")).toEqual(MAP_ROUTE);
    expect(routeOfHash("#health")).toEqual({ view: "health", cardId: null });
    expect(routeOfHash("#activity/a%20b")).toEqual({ view: "activity", cardId: "a b" });
    // Health and the Inbox take no card; an unknown name is the map.
    expect(routeOfHash("#activity/room/a%20b")).toEqual({ view: "activity", cardId: null, roomId: "a b" });
    expect(hashOfRoute(routeOfHash("#activity/room/a%20b"))).toBe("#activity/room/a%20b");
    expect(routeOfHash("#health/riffle")).toEqual({ view: "health", cardId: null });
    expect(routeOfHash("#nope")).toEqual(MAP_ROUTE);
    const run = "0b0e7c1a-6f0e-4b8e-9d5e-0f4a3b2c1d00";
    expect(routeOfHash(`#run/${run}`)).toEqual({ view: "map", cardId: null, run });
    expect(hashOfRoute(routeOfHash(`#run/${run}`))).toBe(`#run/${run}`);
    for (const hash of ["#run", "#run/", "#run/a/b", "#run/a?b"])
      expect(routeOfHash(hash)).toEqual(MAP_ROUTE);
    for (const hash of ["#card", "#card/", "#card/list/run", "#card/list%2Frun", "#card/%zz", "#activity/%"])
      expect(routeOfHash(hash)).toEqual(MAP_ROUTE);
    expect(routeOfHash("#card/list")).toEqual({ view: "map", cardId: "list" });
    expect(hashOfRoute({ view: "map", cardId: "list" as CardId })).toBe("#card/list");
  });

  it("reads the keys that a deploy misses, and nothing else, and never writes them back", () => {
    const add = (query: string) => routeOfHash(`#card/list?${query}`).add;
    const secret = (key: string) => ({ key, secret: true });
    const link = "add=STRIPE_KEY,SITE_URL:plain";
    expect(add(link)).toEqual([secret("STRIPE_KEY"), { key: "SITE_URL", secret: false }]);
    expect(add(encodeURI(link).replaceAll(",", "%2C").replaceAll(":", "%3A"))).toEqual(add(link));
    expect(add("add=A,A:plain,,bad key,1X,B:other,C:plain:plain,D=1,%zz,E&value=x&F")).toEqual([
      secret("A"),
      secret("E"),
    ]);
    for (const query of ["", "add=", "add=:plain", "other=A"])
      expect(routeOfHash(`#card/list?${query}`)).toEqual({ view: "map", cardId: "list" });
    expect(hashOfRoute(routeOfHash(`#card/list?${link}`))).toBe("#card/list");
    // Only the link of a card has them.
    expect(routeOfHash("#activity/list?add=A")).toEqual({ view: "activity", cardId: "list?add=A" });
  });

  it("writes a hash that reads back as the same route, and none for the map", () => {
    expect(hashOfRoute(MAP_ROUTE)).toBe("");
    for (const view of VIEW_IDS.filter((each) => each !== "map")) {
      const route = { view, cardId: null };
      expect(routeOfHash(hashOfRoute(route))).toEqual(route);
    }
    const scoped = { view: "activity" as const, cardId: "pr/88" as CardId };
    expect(hashOfRoute(scoped)).toBe("#activity/pr%2F88");
    expect(routeOfHash(hashOfRoute(scoped))).toEqual(scoped);
  });
});
