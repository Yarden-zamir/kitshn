import { describe, expect, it } from "vitest";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { VIEW_REQUESTS } from "./view-asks.ts";
import { SCREEN_LEVELS } from "./view-contract.ts";

describe("VIEW_REQUESTS", () => {
  const names = Object.entries(VIEW_REQUESTS);
  it.each(names)("gives %s names that somebody can share", (_ask, all) => {
    for (const name of all) {
      if (name.startsWith("screen.")) expect(Object.hasOwn(SCREEN_LEVELS, name), name).toBe(true);
      else if (name !== "action.*") expect(Object.hasOwn(OPERATION_LEVELS, name), name).toBe(true);
    }
  });

  it("keeps the search text apart from the selection", () => {
    const search = names
      .filter(([, all]) => (all as readonly string[]).includes("screen.search"))
      .map(([ask]) => ask);
    expect(search).toEqual(["search"]);
  });
});
