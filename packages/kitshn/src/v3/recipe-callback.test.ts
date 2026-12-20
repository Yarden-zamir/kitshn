import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recipeChildArgv, recipeRuntime, runtimeModule, type RecipeRuntime } from "./recipe-callback.ts";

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

const has = (command: string) => spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;

/** Runs `RECIPE_CHILD` once, answers every heartbeat `ok`, and resolves with its last message and the heartbeats. */
function call(runtime: RecipeRuntime, dir: string, name: string, attempt: number) {
  return new Promise<{ end: unknown; beats: unknown[] }>((resolve, reject) => {
    const [command, ...args] = recipeChildArgv(runtime);
    const child = spawn(command, args, { cwd: dir, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const beats: unknown[] = [];
    let end: unknown = null;
    child.on("message", (message: { type: string; id?: number; checkpoint?: unknown }) => {
      if (message.type === "ready")
        child.send({
          type: "start",
          start: {
            name,
            attempt,
            checkpoint: null,
            inputs: {
              zone: "example.com",
              zones: ["example.com"],
              repo: { owner: "o", name: "app", slug: "app" },
            },
            event: { data: { sha: "abc1234" } },
            runtime: runtimeModule(),
          },
        });
      else if (message.type === "heartbeat") {
        beats.push(message.checkpoint);
        child.send({ type: "heartbeat", id: message.id, status: "ok" });
      } else end = message;
    });
    child.on("error", reject);
    child.on("exit", () => resolve({ end, beats }));
  });
}

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

describe("RECIPE_CHILD", () => {
  for (const kind of ["node", "bun"] as const)
    it.skipIf(!has(kind))(
      `runs the function of a subscription with ${kind} and the kitshn module of start`,
      async () => {
        dir = mkdtempSync(join(tmpdir(), "kitshn-callback-"));
        writeFileSync(join(dir, "kitshn.recipe.ts"), RECIPE);
        const runtime = { kind, path: kind };
        const first = await call(runtime, dir, "build", 1);
        expect(first).toEqual({
          end: { type: "outcome", outcome: { _tag: "snooze", delay: 60_000 } },
          beats: [{ sha: "abc1234" }],
        });
        expect((await call(runtime, dir, "build", 2)).end).toEqual({
          type: "outcome",
          outcome: { _tag: "ack" },
        });
        // The daemon decodes the outcome, so a value that is no outcome reaches it as is.
        expect((await call(runtime, dir, "broken", 1)).end).toEqual({
          type: "outcome",
          outcome: { _tag: "later" },
        });
        expect((await call(runtime, dir, "shell", 1)).end).toEqual({ type: "failed" });
      },
      30_000,
    );
});

describe("recipeRuntime", () => {
  const only =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path);

  it("uses Windows executable names, Path and semicolon-separated folders", () => {
    const env = { Path: "C:\\Node;C:\\Program Files\\Bun" };
    const node = "C:\\Node\\node.exe";
    const bun = "C:\\Program Files\\Bun\\bun.exe";
    expect(recipeRuntime(env, "win32", "C:\\Home", only(node, bun))).toEqual({ kind: "bun", path: bun });
    expect(recipeRuntime(env, "win32", "C:\\Home", only(node))).toEqual({ kind: "node", path: node });
    expect(recipeRuntime({ PATH: "." }, "linux", "/h", only("bun"))).toBeNull();
  });

  it("takes Bun before Node, from PATH and then from the folders that installers use", () => {
    expect(recipeRuntime({ PATH: "/a:/b" }, "linux", "/h", only("/b/node", "/h/.bun/bin/bun"))).toEqual({
      kind: "bun",
      path: "/h/.bun/bin/bun",
    });
    expect(recipeRuntime({ PATH: "/usr/bin:/bin" }, "darwin", "/h", only("/opt/homebrew/bin/node"))).toEqual({
      kind: "node",
      path: "/opt/homebrew/bin/node",
    });
    expect(recipeRuntime({}, "linux", "/h", only())).toBeNull();
  });
});
