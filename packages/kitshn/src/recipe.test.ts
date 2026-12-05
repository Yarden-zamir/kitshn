import { describe, expect, it } from "vitest";
import { readApps } from "./parse.ts";
import { deployOrder, missingNeeds } from "./recipe.ts";

/** The recipe of a `defineApp` file: the app `app` (K-804). */
const readRecipe = (source: string) => (readApps(source) as { readonly app: unknown }).app;

const source = `import { defineApp } from "kitshn";

export default defineApp({
  "cf-app": { assets: { folder: "site" } },
  room: "Games",
});
`;

describe("recipe reader (K-802, K-803)", () => {
  it("reads a literal recipe without running it", () => {
    expect(readRecipe(source)).toEqual({ "cf-app": { assets: { folder: "site" } }, room: "Games" });
  });

  it("refuses code that computes, other imports and other statements", () => {
    expect(() => readRecipe(source.replace('folder: "site"', "folder: process.env.OUT"))).toThrow(/computes/);
    expect(() => readRecipe(source.replace('"site"', "`${1}`"))).toThrow(/computes/);
    expect(() => readRecipe(`import fs from "node:fs";\n${source}`)).toThrow(/imports only/);
    expect(() => readRecipe(`${source}\nconsole.log(1);`)).toThrow(/not allowed/);
  });
});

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
