import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isSupportedNode,
  nodeVersion,
  recipeChildArgv,
  recipeRuntime,
  runtimeModule,
  type RecipeRuntime,
} from "./recipe-callback.ts";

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

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Starts the child as the daemon does, in its own process group, answers `start`, and then does nothing. */
const PARENT = `
const { spawn } = require("node:child_process");
const { command, args, cwd, start } = JSON.parse(process.env.CHILD);
const child = spawn(command, args, { cwd, stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true });
child.on("message", (message) => message.type === "ready" && child.send({ type: "start", start }));
`;

describe("RECIPE_CHILD", () => {
  for (const kind of ["node", "bun"] as const)
    it.skipIf(!has(kind) || process.platform === "win32")(
      `ends in the middle of a function with all that it started when its daemon dies, with ${kind}`,
      { timeout: 45_000 },
      async () => {
        dir = mkdtempSync(join(tmpdir(), "kitshn-callback-"));
        writeFileSync(
          join(dir, "kitshn.recipe.ts"),
          `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { defineApp, service, subscribe } from "kitshn";
const run = async () => {
  const program = spawn("sleep", ["60"], { stdio: "ignore" });
  // A function that catches everything, and a timer that keeps it alive.
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  writeFileSync("pids", process.pid + " " + program.pid + " ");
  await new Promise(() => {});
};
export default defineApp(service({ command: ["sleep", "1d"], subscriptions: { long: subscribe({ on: "github.pushed", runOn: "mac-1", run }) } }));
`,
        );
        const [command, ...args] = recipeChildArgv({ kind, path: kind });
        const inputs = { zone: "z", zones: ["z"], repo: { owner: "o", name: "app", slug: "app" } };
        const start = {
          name: "long",
          attempt: 1,
          checkpoint: null,
          inputs,
          event: {},
          runtime: runtimeModule(),
        };
        const CHILD = JSON.stringify({ command, args, cwd: dir, start });
        const parent = spawn(process.execPath, ["-e", PARENT], {
          env: { ...process.env, CHILD },
          stdio: "ignore",
        });
        const pids = () => {
          const text = existsSync(join(dir!, "pids")) ? readFileSync(join(dir!, "pids"), "utf8") : "";
          return text.endsWith(" ") ? text.trim().split(" ").map(Number) : [];
        };
        let seen: number[] = [];
        try {
          await vi.waitFor(() => expect(pids()).toHaveLength(2), 20_000);
          seen = pids();
          expect(seen.map(alive)).toEqual([true, true]);
          parent.kill("SIGKILL");
          await vi.waitFor(() => expect(seen.map(alive)).toEqual([false, false]), 15_000);
        } finally {
          parent.kill("SIGKILL");
          for (const pid of seen) if (alive(pid)) process.kill(pid, "SIGKILL");
        }
      },
    );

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

  it("skips Node older than 24 and picks a later supported Node, or returns null when none qualifies", () => {
    const oldNode = "/usr/bin/node";
    const newNode = "/usr/local/bin/node";
    const supported = (path: string) => path === newNode;
    expect(
      recipeRuntime({ PATH: "/usr/bin:/usr/local/bin" }, "linux", "/h", only(oldNode, newNode), supported),
    ).toEqual({ kind: "node", path: newNode });
    expect(recipeRuntime({ PATH: "/usr/bin" }, "linux", "/h", only(oldNode), supported)).toBeNull();
  });

  it("prefers a Node that said its version over one that gave no answer, and takes that one last", () => {
    const [silent, good] = ["/usr/bin/node", "/usr/local/bin/node"];
    const env = { PATH: "/usr/bin:/usr/local/bin" };
    const supported = (path: string) => (path === good ? true : null);
    expect(recipeRuntime(env, "linux", "/h", only(silent, good), supported)).toEqual({
      kind: "node",
      path: good,
    });
    expect(recipeRuntime(env, "linux", "/h", only(silent), supported)).toEqual({
      kind: "node",
      path: silent,
      unproven: true,
    });
  });

  it("asks a binary for its version once, again when it changes or gave no answer", () => {
    dir = mkdtempSync(join(tmpdir(), "kitshn-node-ver-"));
    const binary = join(dir, "node");
    let answer: string | null = null;
    let calls = 0;
    const supported = () =>
      isSupportedNode(binary, () => {
        calls++;
        return answer;
      });
    writeFileSync(binary, "old");
    expect([supported(), supported(), calls]).toEqual([null, null, 2]);
    answer = "v20.11.0";
    expect([supported(), supported(), calls]).toEqual([false, false, 3]);
    writeFileSync(binary, "a newer one");
    answer = "v24.0.0-rc.1";
    expect([supported(), supported(), calls]).toEqual([true, true, 4]);
  });

  it.skipIf(process.platform === "win32")("reads --version, and knows a failure from no answer", () => {
    dir = mkdtempSync(join(tmpdir(), "kitshn-node-ver-"));
    const shim = join(dir, "node");
    const write = (line: string) => {
      writeFileSync(shim, `#!/bin/sh\n${line}\n`);
      chmodSync(shim, 0o755);
    };
    write('echo "$1 v20.11.0"');
    // No limit of its own: how fast this machine starts a process is not the subject.
    expect(nodeVersion(shim, 0)).toBe("--version v20.11.0");
    write("exit 1");
    expect(nodeVersion(shim, 0)).toBe("");
    write("exec sleep 60");
    expect(nodeVersion(shim, 50)).toBeNull();
  });
});
