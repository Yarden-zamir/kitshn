import { describe, expect, it } from "vitest";
import { defineApp, defineApps } from "./index.ts";

// The package typecheck runs this file, so each `@ts-expect-error` below must stay an error.
describe("recipe types (K-804, K-820)", () => {
  const site = { "cf-app": { assets: { folder: "site" } } } as const;

  it("takes only the keys of the file in needs.apps", () => {
    expect(Object.keys(defineApps({ app: site, cv: { ...site, needs: { apps: ["app"] } } }))).toEqual([
      "app",
      "cv",
    ]);
    // @ts-expect-error: no app of the file has the key "ap".
    defineApps({ app: site, cv: { ...site, needs: { apps: ["ap"] } } });
    // @ts-expect-error: one app has no other app to need.
    defineApp({ ...site, needs: { apps: ["api"] } });
  });

  it("takes a recipe with no card id, with runsOn, room and public", () => {
    const app = defineApp({
      compose: { file: "compose.yml", hostname: "demo.example.com", runsOn: ["docker", "arch:arm64"] },
      room: "Games",
      public: true,
    });
    expect(app.compose.runsOn).toEqual(["docker", "arch:arm64"]);
    // @ts-expect-error: public is a boolean.
    defineApp({ ...app, public: "yes" });
  });
});
