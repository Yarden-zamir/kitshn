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
