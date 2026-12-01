import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Loads an entry in plain Node (type stripping) with a resolve hook that fails on `effect`, so the check follows
 * the real runtime import graph and not a reading of the source.
 */
function loadWithoutEffect(entry: string) {
  const url = new URL(entry, import.meta.url).href;
  const script = `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "effect" || specifier.startsWith("effect/")) throw new Error("runtime import of effect");
        return next(specifier, context);
      },
    });
    await import(${JSON.stringify(url)});
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
}

describe("@kitshn/core/client", () => {
  it("has no runtime import of effect", () => {
    const run = loadWithoutEffect("./client.ts");
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("the check catches the server entry, which imports effect", () => {
    const run = loadWithoutEffect("./index.ts");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("runtime import of effect");
  });
});
