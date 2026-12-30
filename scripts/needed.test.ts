// Which jobs a change leaves out, and that nothing outside this function knows more jobs or files.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parts } from "./checks.ts";
import { given, JOBS, leftOut, LINUX } from "./needed.ts";

const root = join(import.meta.dirname, "..");
const WORKERS = Object.keys(parts).filter((name) => name.startsWith("workers-"));
const BROWSER = Object.keys(parts).filter((name) => name.startsWith("browser-"));
const ALL = Object.keys(JOBS);

const TABLE: readonly (readonly [files: string | string[], left: readonly string[]])[] = [
  // One package alone.
  ["packages/ui/src/rooms/CardJobs.tsx", [...WORKERS, "edge", "daemon", "installer", "updates"]],
  ["packages/edge/test/v3-screens.test.ts", [...BROWSER, "packages", "daemon", "updates"]],
  ["packages/daemon/src/v3/compose.ts", [...BROWSER, ...WORKERS, "edge", "packages", "installer"]],
  // A file that a job of another package takes too.
  ["packages/ui/src/ask/demo-calls.ts", [...WORKERS, "daemon", "installer", "updates"]],
  ["packages/ui/src/lib/state.ts", ["edge", "daemon", "installer", "updates"]],
  ["packages/edge/src/v3/kernel/op.ts", [...BROWSER, "updates"]],
  ["packages/edge/src/v3/shared/reads.ts", []],
  ["packages/core/src/rule.ts", []],
  // Two packages need the jobs of both.
  [
    ["packages/ui/src/rooms/CardJobs.tsx", "packages/edge/test/v3-screens.test.ts"],
    ["daemon", "updates"],
  ],
  // Docs, and a guide that a test reads.
  ["docs/internals/access.md", ALL],
  ["README.md", ALL],
  ["docs/user/cards.md", ALL.filter((name) => name !== "packaging")],
  ["docs/user/copy-site.md", ALL.filter((name) => !["packaging", "edge"].includes(name))],
  ["site/index.html", ALL],
  // A file that is gone, or that nothing names, counts for its package.
  ["packages/edge/src/v3/gone.ts", [...BROWSER, "packages", "daemon", "updates"]],
  // In doubt, everything.
  [[], []],
  ["pnpm-lock.yaml", []],
  ["kitshn.recipe.ts", []],
  [".github/workflows/edge.yml", []],
  ["scripts/needed.ts", []],
  ["packages/ui/package.json", []],
  ["packages/edge/vitest.config.ts", []],
  ["new-folder/file.ts", []],
  [["docs/internals/access.md", ".bun-version"], []],
];
test.each(TABLE)("%p", (files, left) => {
  expect([...leftOut([files].flat())].sort()).toEqual([...left].sort());
});

test("each job of the checks has a rule, and only static runs for every change", () => {
  expect([...Object.keys(parts), ...LINUX, "packaging", "updates"].filter((name) => !(name in JOBS))).toEqual(
    ["static"],
  );
});

test("each import of another package leads to a file", () => {
  // Without it, a change there would not reach the job, and nobody would hear of it.
  const names = new Set(
    [...new Bun.Glob("packages/*/{src,test,scripts}/**/*.{ts,tsx}").scanSync(root)].flatMap((file) =>
      [...readFileSync(join(root, file), "utf8").matchAll(/ from "((?:@kitshn\/|kitshn\/)[\w/-]+)";/g)].map(
        ([, name]) => name!,
      ),
    ),
  );
  expect(names.size).toBeGreaterThan(5);
  for (const name of names) expect(existsSync(given(name) ?? ""), name).toBe(true);
});
