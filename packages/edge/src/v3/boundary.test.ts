import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const V3 = import.meta.dirname;
const V2_WORKER = resolve(V3, "../worker");

/** Every module path that a file names in `from "<path>"` or `import("<path>")`. */
const importsOf = (text: string) =>
  [...text.matchAll(/(?:from|import\()\s*"([^"]+)"/g)].flatMap((match) => (match[1] ? [match[1]] : []));

describe("src/v3", () => {
  // `src/worker` is v2 and goes at the cutover, so v3 must stand without it.
  it("imports nothing from src/worker", () => {
    const files = readdirSync(V3, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".ts"),
    );
    const offenders = files.flatMap((file) =>
      importsOf(readFileSync(join(V3, file), "utf8"))
        .filter((path) => path.startsWith(".") && resolve(V3, file, "..", path).startsWith(`${V2_WORKER}/`))
        .map((path) => `${relative(V3, join(V3, file))}: ${path}`),
    );
    expect(offenders).toEqual([]);
  });
});
