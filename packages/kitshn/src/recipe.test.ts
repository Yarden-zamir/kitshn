import { describe, expect, it } from "vitest";
import { deployOrder, missingNeeds } from "./recipe.ts";

describe("several apps per repo (K-804, K-820)", () => {
  const app = (needs?: ReadonlyArray<string>) => ({
    static: { output: "site" },
    deploy: [{ on: "push", name: "prod" }],
    ...(needs ? { needs: { apps: needs } } : {}),
  });
  it("deploys each app after the apps it needs, ties by key", () => {
    expect(deployOrder({ web: app(["api"]), api: app(["db"]), db: app(), docs: app() })).toEqual({
      order: ["db", "api", "docs", "web"],
    });
  });
  it("merges newly ready apps into the ready keys in lexical order", () => {
    expect(
      deployOrder({ z: app(), g: app(), c: app(), f: app(), d: app(), b: app(["c"]), a: app(["c", "d"]) }),
    ).toEqual({
      order: ["c", "b", "d", "a", "f", "g", "z"],
    });
  });
  it("orders a large reverse chain without repeatedly scanning blocked apps", () => {
    const keys = Array.from({ length: 10000 }, (_, i) => "k" + String(i).padStart(5, "0"));
    const graph = Object.fromEntries(keys.map((key, i) => [key, app(keys.slice(i + 1, i + 2))]));
    expect(deployOrder(graph)).toEqual({ order: keys.reverse() });
  });
  it("skips an app when an app it needs failed or was skipped, and counts nothing to do as deployed", () => {
    const results = new Map([
      ["db", "done"],
      ["api", "failed"],
      ["queue", "skipped"],
    ] as const);
    expect(missingNeeds(app(["db"]), results)).toEqual([]);
    expect(missingNeeds(app(["db", "api", "queue"]), results)).toEqual(["api", "queue"]);
    expect(missingNeeds(app(), results)).toEqual([]);
  });
});
