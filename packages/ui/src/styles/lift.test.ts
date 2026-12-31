import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "bun:test";

const SRC = join(import.meta.dirname, "..");

it("lifts nothing under the pointer outside lift.css, because only that keeps the pointer on it", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".css"),
  );
  expect(files.length).toBeGreaterThan(20);
  const others = files
    .filter((file) => !file.endsWith("lift.css"))
    .flatMap((file) =>
      [...readFileSync(join(SRC, file), "utf8").matchAll(/([^{};]*:hover[^{};]*)\{([^{}]*)\}/g)]
        .filter(([, , body]) => /transform: translate\(|[^-]translate:/.test(body!))
        .map(([, selector]) => selector!.replace(/\/\*[^]*?\*\//g, "").trim()),
    );
  // These also hold it without a pointer on them. The list has the strip for each.
  expect(others.toSorted()).toEqual(
    [
      'button.chip:hover,\n.chip[aria-pressed="true"]',
      ".room-pill:hover,\n.room-pill.previewing",
      '.tier-plus:hover,\n.tier-plus[aria-expanded="true"]',
    ].toSorted(),
  );
});
