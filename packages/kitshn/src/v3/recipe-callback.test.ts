import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The runner is Bun only (the daemon's `event-run` child), so this test runs it in a Bun process.
const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
const RUNNER = fileURLToPath(new URL("./recipe-callback.ts", import.meta.url));

const RECIPE = `import { defineApp, service, snooze, subscribe } from "kitshn";
export default defineApp(service({
  command: ["sleep", "1d"],
  subscriptions: {
    build: subscribe({
      on: "github.pushed",
      runOn: "mac-1",
      run: async (event, context) => {
        const status = await context.heartbeat({ sha: event.data.sha });
        return context.attempt > 1 ? undefined : snooze(status === "ok" ? "1m" : "1h");
      },
    }),
    broken: subscribe({ on: "github.pushed", runOn: "mac-1", run: () => ({ _tag: "later" }) as never }),
    shell: subscribe({ on: "github.pushed", runOn: "mac-1", run: "make" }),
  },
}));
`;

const SCRIPT = `import { runRecipeCallback } from ${JSON.stringify(RUNNER)};
const [dir] = process.argv.slice(2);
const beats = [];
const call = (name, attempt) =>
  runRecipeCallback({
    dir, name, attempt, checkpoint: null,
    inputs: { zone: "example.com", zones: ["example.com"], repo: { owner: "o", name: "app", slug: "app" } },
    event: { data: { sha: "abc1234" } },
    heartbeat: async (checkpoint) => (beats.push(checkpoint), "ok"),
  }).then((outcome) => outcome, (error) => ({ error: String(error.message) }));
console.log(JSON.stringify([await call("build", 1), await call("build", 2), await call("broken", 1), await call("shell", 1), beats]));
`;

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

describe("runRecipeCallback", () => {
  it.skipIf(!hasBun)("runs the function of a subscription with the in-memory kitshn module", () => {
    dir = mkdtempSync(join(tmpdir(), "kitshn-callback-"));
    writeFileSync(join(dir, "kitshn.recipe.ts"), RECIPE);
    writeFileSync(join(dir, "run.mjs"), SCRIPT);
    const result = spawnSync("bun", [join(dir, "run.mjs"), dir], { encoding: "utf8", timeout: 20_000 });
    expect(result.stderr).toBe("");
    const [first, second, broken, shell, beats] = JSON.parse(result.stdout) as unknown[];
    expect(first).toEqual({ _tag: "snooze", delay: 60_000 });
    expect(second).toEqual({ _tag: "ack" });
    expect(broken).toEqual({ error: expect.stringContaining("the function of broken returned no outcome") });
    expect(shell).toEqual({
      error: expect.stringContaining("no subscription shell whose run is a function"),
    });
    expect(beats).toEqual([{ sha: "abc1234" }, { sha: "abc1234" }]);
  });
});
