import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateRecipe,
  inputsFor,
  isBunVirtual,
  leakedSecrets,
  recipeChildEnv,
  runtimeModule,
} from "./evaluate.ts";

// A spy that still runs the child, so a test can read how evaluateRecipe spawns it.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitshn-eval-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const inputs = () => inputsFor(dir, { GITHUB_REPOSITORY: "Yarden-zamir/Me" }, ["example.com", "example.org"]);

describe("evaluating kitshn.recipe.ts (K-803)", () => {
  it("runs a recipe of a CommonJS repo as TypeScript ESM, with the kitshn module from memory", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "commonjs" }));
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      `import { defineApps, cfApp } from "kitshn";
const label: string = "cv";
export default defineApps(({ repo, zones }) => ({
  app: cfApp({ assets: "site", hostname: ["www", zones[1]!] }),
  cv: cfApp({ assets: "cv", hostname: label, previews: true }),
}));
`,
    );
    expect(evaluateRecipe(dir, inputs(), {})).toEqual({
      app: { "cf-app": { assets: { folder: "site" }, hostname: ["www.example.com", "example.org"] } },
      cv: {
        "cf-app": { assets: { folder: "cv" }, hostname: "cv.example.com" },
        previews: { hostname: "me-cv-pr-{pr}.example.com" },
      },
    });
  });

  it("gives the recipe no credential of the deploy", () => {
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      `import { defineApp, site } from "kitshn";
const seen = ["KITSHN_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "KITSHN_PARAMS_JSON", "KITSHN_SERVER", "CLOUDFLARE_API_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]
  .filter((name) => process.env[name] !== undefined).join(",");
export default defineApp(site({ output: seen || "none" }));
`,
    );
    const env = {
      KITSHN_TOKEN: "a:b",
      CLOUDFLARE_API_TOKEN: "cf",
      NPM_TOKEN: "npm",
      AWS_SECRET_ACCESS_KEY: "aws",
      AWS_SESSION_TOKEN: "session",
      GH_TOKEN: "x",
      GitHub_Token: "also stripped on Windows",
      GITHUB_TOKEN: "y",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "z",
      KITSHN_PARAMS_JSON: "/tmp/p",
      KITSHN_SERVER: "https://k.example.com",
      PATH: process.env["PATH"],
    };
    expect(evaluateRecipe(dir, inputs(), env)).toEqual({ app: { site: { output: "KITSHN_SERVER" } } });
    expect(Object.keys(recipeChildEnv(env)).sort()).toEqual(["KITSHN_SERVER", "PATH"]);
  });

  it("spawns the child as Windows allows, and removes its temporary folder after a pass and a failure", () => {
    const temp = mkdtempSync(join(tmpdir(), "kitshn-tmp-"));
    const before = process.env["TMPDIR"];
    process.env["TMPDIR"] = temp;
    try {
      writeFileSync(
        join(dir, "kitshn.recipe.ts"),
        `import { defineApp, site } from "kitshn";\nexport default defineApp(site({ output: "dist" }));\n`,
      );
      expect(evaluateRecipe(dir, inputs(), {})).toEqual({ app: { site: { output: "dist" } } });
      const [, , options] = vi.mocked(spawnSync).mock.lastCall!;
      // Windows gives a child no pipe above fd 2 and caps an env var at 32,767 characters.
      expect(options?.stdio).toEqual(["ignore", "pipe", "pipe"]);
      for (const value of Object.values(options?.env ?? {})) expect(value?.length ?? 0).toBeLessThan(4096);
      expect(readdirSync(temp)).toEqual([]);

      writeFileSync(join(dir, "kitshn.recipe.ts"), `throw new Error("broken recipe");\n`);
      expect(() => evaluateRecipe(dir, inputs(), {})).toThrow("broken recipe");
      expect(readdirSync(temp)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = before;
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("names the rename when a repo still has kitshn.config.ts", () => {
    writeFileSync(join(dir, "kitshn.config.ts"), "export default {};\n");
    expect(() => evaluateRecipe(dir, inputs(), {})).toThrow(
      "kitshn.config.ts was replaced by kitshn.recipe.ts",
    );
  });

  it("fails with the message of a recipe that throws, and without a default export", () => {
    writeFileSync(join(dir, "kitshn.recipe.ts"), `throw new Error("broken recipe");\n`);
    expect(() => evaluateRecipe(dir, inputs(), { PATH: process.env["PATH"] })).toThrow("broken recipe");
    writeFileSync(join(dir, "kitshn.recipe.ts"), `export const x = 1;\n`);
    expect(() => evaluateRecipe(dir, inputs(), { PATH: process.env["PATH"] })).toThrow(
      "export default defineApp",
    );
    writeFileSync(join(dir, "kitshn.recipe.ts"), `import { $ } from "bun";\nexport default $;\n`);
    expect(() => evaluateRecipe(dir, inputs(), { PATH: process.env["PATH"] })).toThrow(
      'imports "bun", and a deploy reads it with Node. Import it in your function: await import("bun").',
    );
    // A recipe that goes on without it is fine.
    writeFileSync(
      join(dir, "kitshn.recipe.ts"),
      `import { defineApp, site } from "kitshn";
try { await import("bun"); } catch (error) { console.warn(error.message); }
export default defineApp(site({ output: "dist" }));\n`,
    );
    expect(evaluateRecipe(dir, inputs(), { PATH: process.env["PATH"] })).toEqual({
      app: { site: { output: "dist" } },
    });
  });
});

describe("the output secret scan", () => {
  const json = JSON.stringify({ app: { env: { A: { kind: "literal", value: 'pass"word-123' } } } });

  it("finds a params secret or a credential of the environment, also JSON-escaped", () => {
    expect(leakedSecrets(json, { secrets: { KITSHN_DB: 'pass"word-123' } }, {})).toEqual(["KITSHN_DB"]);
    expect(leakedSecrets('{"t":"ghp_abcdef"}', {}, { GH_TOKEN: "ghp_abcdef" })).toEqual(["GH_TOKEN"]);
    expect(leakedSecrets('{"t":"cf-token-1"}', {}, { CLOUDFLARE_API_TOKEN: "cf-token-1" })).toEqual([
      "CLOUDFLARE_API_TOKEN",
    ]);
  });

  it("never flags public config: KITSHN_SERVER, the artifact variables, the params file and short values", () => {
    const text = JSON.stringify({
      server: "https://k.example.com",
      path: "dist",
      params: "/tmp/p.json",
      v: "1",
      port: "8080123",
    });
    const env = {
      KITSHN_SERVER: "https://k.example.com",
      KITSHN_ARTIFACT_PATH: "dist",
      KITSHN_PARAMS_JSON: "/tmp/p.json",
    };
    expect(leakedSecrets(text, { secrets: { KITSHN_FLAG: "1", KITSHN_PORT: "8080123" } }, env)).toEqual([]);
  });
});

describe("the kitshn module of a recipe in a compiled Bun binary", () => {
  const BUNFS = "file:///$bunfs/root/kitshn";

  it("takes the bundle that the build defines and reads no file next to the virtual /$bunfs/ path", () => {
    expect(runtimeModule("export const x = 1;", BUNFS)).toEqual({
      source: "export const x = 1;",
      format: "module",
    });
  });

  it("fails with a clear message, not ENOENT, when a binary carries no source", () => {
    for (const url of [BUNFS, "file:///B:/~BUN/root/kitshn.exe"]) {
      expect(isBunVirtual(url)).toBe(true);
      expect(() => runtimeModule(null, url)).toThrow("carries no kitshn module for recipes");
    }
  });

  it("reads src/index.ts from the disk outside a binary", () => {
    const fromDisk = runtimeModule(null);
    expect(fromDisk.format).toBe("module-typescript");
    expect(fromDisk.source).toContain("export const defineApp");
  });
});
