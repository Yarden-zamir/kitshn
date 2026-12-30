import { describe, expect, it } from "vitest";
import { OPERATION_LEVELS } from "./levels.generated.ts";
import { VIEW_REQUESTS } from "./view-contract.ts";

describe("VIEW_REQUESTS", () => {
  const names = Object.entries(VIEW_REQUESTS);
  it.each(names)("gives %s a name that somebody can share", (_ask, name) => {
    if (name.startsWith("screen.")) expect(name).toMatch(/^screen\.(read|select|open|search|arrange)$/);
    else expect(Object.hasOwn(OPERATION_LEVELS, name)).toBe(true);
  });

  it("keeps the search text apart from the selection", () => {
    const search = names.filter(([, name]) => name === "screen.search").map(([ask]) => ask);
    expect(search).toEqual(["search"]);
  });
});
