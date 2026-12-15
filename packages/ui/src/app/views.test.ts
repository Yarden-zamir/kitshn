// @vitest-environment node
import type { CardId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { MAP_ROUTE, VIEW_IDS, hashOfRoute, routeOfHash } from "./views.ts";

describe("view routes", () => {
  it("reads each view and the card of Activity and Releases from the hash", () => {
    expect(routeOfHash("")).toEqual(MAP_ROUTE);
    expect(routeOfHash("#health")).toEqual({ view: "health", cardId: null });
    expect(routeOfHash("#releases/riffle")).toEqual({ view: "releases", cardId: "riffle" });
    expect(routeOfHash("#activity/a%20b")).toEqual({ view: "activity", cardId: "a b" });
    // Health and the Inbox take no card; an unknown name is the map.
    expect(routeOfHash("#health/riffle")).toEqual({ view: "health", cardId: null });
    expect(routeOfHash("#nope")).toEqual(MAP_ROUTE);
    for (const hash of ["#card", "#card/", "#card/list/run", "#card/list%2Frun", "#card/%zz", "#activity/%"])
      expect(routeOfHash(hash)).toEqual(MAP_ROUTE);
    expect(routeOfHash("#card/list")).toEqual({ view: "map", cardId: "list" });
    expect(hashOfRoute({ view: "map", cardId: "list" as CardId })).toBe("#card/list");
  });

  it("writes a hash that reads back as the same route, and none for the map", () => {
    expect(hashOfRoute(MAP_ROUTE)).toBe("");
    for (const view of VIEW_IDS.filter((each) => each !== "map")) {
      const route = { view, cardId: null };
      expect(routeOfHash(hashOfRoute(route))).toEqual(route);
    }
    const scoped = { view: "releases" as const, cardId: "pr/88" as CardId };
    expect(hashOfRoute(scoped)).toBe("#releases/pr%2F88");
    expect(routeOfHash(hashOfRoute(scoped))).toEqual(scoped);
  });
});
