import { importDoDraft } from "@kitshn/core/client";
import { sealJoin } from "@kitshn/core/machine";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pathsFor, type Platform } from "../service.ts";
import { compileDaemon, releaseDefines } from "../../scripts/compile.ts";
import { recoveryFiles } from "./connect.ts";
import { buildCli, invoke, isolatedEnv } from "./binary-fixture.ts";

const folder = mkdtempSync(join(tmpdir(), "k3-"));
const binary = join(folder, "kitshn");
const cli = join(folder, "kitshn.mjs");
// The binary of a release: the same compile and defines as scripts/build.ts.
beforeAll(() => {
  compileDaemon(null, binary, releaseDefines("dev"), { env: isolatedEnv(folder), stdio: "pipe" });
}, 120_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the compiled daemon", () => {
  // A module that main.ts loads and that imports a value of main.ts waits for the entry, which waits for it: from source
  // every command runs, but the release binary hangs, and an update strands the machine. So each kind of command that
  // loads its own modules runs here once: `run` (daemon.ts), `status` (machine-cli.ts) and a setup command
  // (setup-cli.ts).
  const machineFile = join(folder, "machine.json");

  const run = (...args: string[]) =>
    spawnSync(binary, args, { encoding: "utf8", env: isolatedEnv(folder), cwd: folder, timeout: 20_000 });

  it("rejects an unsupported join URL without replacing a pending key", () => {
    const home = mkdtempSync(join(folder, "join-"));
    const env = isolatedEnv(home);
    const config = pathsFor(process.platform as Platform, env, home).config;
    mkdirSync(dirname(config), { recursive: true });
    const pending = join(dirname(config), "machine.key.rekey");
    writeFileSync(pending, "pending");
    const result = spawnSync(binary, ["join", "example", "--server", "ftp://example.invalid"], {
      env,
      cwd: home,
      encoding: "utf8",
      timeout: 10000,
    });
    expect(readFileSync(pending, "utf8") === "pending").toBe(true);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--server");
  });

  it("joins a card again on the same computer: new credentials, revisions from the start, the same installation", async () => {
    const home = mkdtempSync(join(folder, "again-"));
    const env = isolatedEnv(home);
    const paths = pathsFor(process.platform as Platform, env, home);
    let trades = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request): Promise<Response> => {
        const { code } = (await request.json()) as { code: string };
        const n = String(++trades);
        const secrets = {
          server: server.url.origin,
          machineId: "mac",
          tunnelToken: n,
          clientId: n,
          clientSecret: n,
        };
        return Response.json(await sealJoin(code, secrets));
      },
    });
    const joins = async () => {
      const args = [binary, "join", "kjt_code", "--server", server.url.origin];
      const child = Bun.spawn(args, { env, cwd: home, stdout: "pipe", stderr: "pipe", timeout: 10_000 });
      expect(await child.exited, await child.stderr.text()).toBe(0);
      const machine = JSON.parse(readFileSync(paths.config, "utf8")) as { clientId: string };
      return {
        clientId: machine.clientId,
        key: readFileSync(join(dirname(paths.config), "machine.key"), "utf8"),
      };
    };
    try {
      const identity = { server: server.url.origin, machineId: "mac" };
      const first = await joins();
      const before = recoveryFiles(paths.data, identity);
      before.cursor.write(7);
      const second = await joins();
      expect([first.clientId, second.clientId]).toEqual(["1", "2"]);
      expect(second.key).not.toBe(first.key);
      const after = recoveryFiles(paths.data, identity);
      expect([after.installation, after.cursor.read()]).toEqual([before.installation, 0]);
    } finally {
      await server.stop(true);
    }
  });

  it("starts: it reaches its machine files instead of hanging on the import of its modules", () => {
    const ran = run("run", "--data", folder, "--config", machineFile);
    expect(ran.error).toBeUndefined();
    expect(ran.stderr).toContain("this machine has not joined yet");
  });

  it.skipIf(process.platform === "win32")(
    "a second kitshn run changes nothing of the daemon that runs, and says how to go on (K-601)",
    async () => {
      const data = mkdtempSync(join(folder, "second-"));
      const socket = join(data, "plugins.sock");
      writeFileSync(join(data, "session-port"), "58190");
      const first = createServer((client) => client.on("data", () => client.write("{}\n")));
      await new Promise<void>((done) => first.listen(socket, done));
      try {
        const { ino } = statSync(socket);
        const args = [binary, "run", "--data", data, "--config", machineFile];
        const env = isolatedEnv(data);
        const second = Bun.spawn(args, { env, cwd: data, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
        expect(await second.exited).toBe(1);
        const says = await second.stderr.text();
        expect(says).toContain("kitshn service restart");
        expect(says).toContain("kitshn run <machine>");
        expect(readdirSync(data).sort()).toEqual(["plugins.sock", "session-port"]);
        expect(readFileSync(join(data, "session-port"), "utf8")).toBe("58190");
        expect(statSync(socket).ino).toBe(ino);
      } finally {
        first.close();
      }
    },
  );

  it("answers status and a setup command", () => {
    const status = run("status", "--data", folder, "--config", machineFile);
    expect(status.error).toBeUndefined();
    expect(status.stderr).toContain("this machine has not joined yet");
    const servers = run("servers", "--help");
    expect(servers.error).toBeUndefined();
    expect(servers.status, servers.stderr).toBe(0);
  });

  it("answers help and a Tab with no login: the help module and the completion of the app CLI", () => {
    const help = run("--help");
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("Daemon & setup");
    const vault = run("vault", "--help");
    expect(vault.status, vault.stderr).toBe(0);
    expect(vault.stdout).toContain("kitshn vault - read and set the keys of your stores");
    const tab = run("__complete", "--shell", "bash", "--", "sta");
    expect(tab.status, tab.stderr).toBe(0);
    expect(tab.stdout).toBe(":\nstate\nstats\nstatus\n");
    expect(tab.stderr).toBe("");
  });

  it("writes the editor types of a recipe, with no tsc or source beside the binary", () => {
    const app = join(folder, "app");
    mkdirSync(app);
    const types = run("types", "--dir", app);
    expect(types.status, types.stderr).toBe(0);
    expect(readFileSync(join(app, "kitshn-env.d.ts"), "utf8")).toContain("defineApp");
  });
});

describe.each([
  { name: "npm CLI", executable: ["node", cli] },
  { name: "compiled daemon", executable: [binary] },
])("$name argument handling", ({ name, executable }) => {
  if (name === "npm CLI") beforeAll(() => buildCli(folder, cli), 60_000);

  it.each([
    "--as-machine --help",
    "--dir foo --help",
    "--server https://example.invalid -h",
    "--help deploy",
  ])("shows offline help for %s", async (line) => {
    const result = await invoke(executable, line, "offline");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("deploy");
    expect(result.calls).toEqual([]);
  });
  it("shows help for a subcommand without a server or login", async () => {
    const result = await invoke(executable, "asks wait arbitrary --help", "offline");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("asks wait");
    expect(result.calls).toEqual([]);
  });

  it("offers ssh-agent after the boolean --env and --target prefix", async () => {
    const result = await invoke(
      executable,
      ["__complete", "--shell", "bash", "--", "--env", "--target", "box", "ssh-a"],
      "offline",
    );
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")).toContain("ssh-agent");
    expect(result.calls).toEqual([]);
  });

  it.each([
    ["draft groceries search area=dairy --detach", "kitshn do groceries search area=dairy --detach --server"],
    ["__complete --shell bash -- draft groceries search area=d", "area=dairy"],
    ["ls Shop", "groceries"],
    ["show groceries search", "produce | dairy"],
    ["whoami", "Alex (alex)"],
    ["__complete --shell bash -- do groceries search area=d", "area=dairy"],
  ])("discovers via passive reads for %s", async (command, expected) => {
    const result = await invoke(executable, command);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(expected);
    expect(result.calls).toMatchObject([
      { path: "/mcp", input: { method: "tools/list" } },
      { path: "/op/state.read", input: { _passive: true } },
    ]);
    expect(result.evaluated).toBe(false);
  });

  it("round-trips a detached JSON draft into the map without dispatch", async () => {
    const result = await invoke(executable, "draft groceries search area=dairy --detach --json");
    expect(result.code, result.stderr).toBe(0);
    const { map, draft, command } = JSON.parse(result.stdout);
    expect(map).toBe(draft.server + "/#card/groceries");
    expect(draft).toEqual({
      server: expect.stringMatching(/^http:\/\/127[.]0[.]0[.]1:/),
      cardId: "groceries",
      action: "search",
      detach: true,
      params: { area: "dairy" },
    });
    const visible = {
      cards: [
        {
          id: "groceries",
          title: "Shopping",
          roomId: "home",
          placeId: null,
          look: "compose",
          configs: {
            actions: {
              search: {
                title: "Find food",
                level: "use",
                params: { area: { type: "enum", values: ["produce", "dairy"] } },
              },
            },
          },
        },
      ],
      rooms: [],
    };
    expect(importDoDraft(command, draft.server, visible)).toMatchObject({ ok: true, draft });
    expect(importDoDraft(command, "https://other.example", visible)).toMatchObject({
      ok: false,
      code: "server",
    });
    expect(result.calls).toMatchObject([
      { path: "/mcp", input: { method: "tools/list" } },
      { path: "/op/state.read", input: { _passive: true } },
    ]);
  });

  it("checks grammar before resolving the caller's identity", async () => {
    const result = await invoke(executable, "deploy web", "invalid");
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain("--app <key>");
    expect(result.calls).toEqual([]);
  });

  it.each([
    "--",
    "-- deploy",
    "draft groceries search",
    "draft groceries search --detach --stdin",
    "draft groceries search --detach --secrets vault",
    "- restart",
    "- inspect",
    "run box echo --detach",
    "vault run personal df -h",
    "share 0",
    "logs box --plugin bad/name",
    "op state.read {bad",
    "do box bad/name",
    "cp a b",
    "example_private",
    "deploy --example_private",
    "deploy --app --example_private",
    "clip --clear --ttl example_private",
    "send a box --offline --ttl example_private",
    "share 5173 --ttl example_private",
    "tool call state.read --arg _intent=old --intent new",
    'tool call state.read {"_intent":"old"} --intent new',
    "--server example_private deploy",
    "deploy --server example_private",
    "deploy --server ftp://example.invalid",
    "deploy --server https://example_private@example.invalid",
    "clip --ttl bad",
    "ssh-agent --target box --ask-timeout abc",
  ])("refuses %s before identity selection", async (line) => {
    const result = await invoke(executable, line, "invalid");
    expect(result.stdout + result.stderr).not.toContain("example_private");
    expect(result.code, result.stderr).toBe(2);
    expect(result.calls).toEqual([]);
  });
  it.each([
    ["deploy web", /--app <key>/],
    ["deploy --check", /\bkitshn check\b/],
    ["restart box api", /--service/],
    ["rollback box r-41", /--release/],
    ["op jobs.list --arg cardId=box", /JSON|tool call/],
    ["tool call state.read --passkey", /--passkey/],
    ["op state.read --passkey --passkey", /--passkey/],
    ["logs box --plugin cf-app --tail 1", /--tail/],
    ["check --json", /--json/],
    ["run box df -h", /--/],
    ["run box ls -la", /Pass -- before/],
    ["ssh box sh -c x", /Pass -- before/],
    ["vault run personal cmd --foreign", /Pass -- before/],
  ] as const)("rejects %s before running a recipe or sending any request", async (command, hint) => {
    const result = await invoke(executable, command);
    expect({ code: result.code, calls: result.calls, evaluated: result.evaluated }, result.stderr).toEqual({
      code: 2,
      calls: [],
      evaluated: false,
    });
    expect(result.stderr).toMatch(hint);
  });

  it.each(["store", "erase"])("accepts Git's %s callback with --write", async (action) => {
    const result = await invoke(executable, ["git-cred", "--write", action]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.stdout).toBe("");
  });

  it.each(["deploy --app web", "--app web deploy"])("%s requests approval for web alone", async (line) => {
    const result = await invoke(executable, line);
    expect(result.code, result.stderr).toBe(3);
    expect(result.evaluated).toBe(true);
    expect(result.calls).toMatchObject([
      { path: "/op/deploy.context" },
      { path: "/op/release.deploy", input: { cardId: "web" } },
    ]);
  });

  it.each([
    ["restart box --service api", "/op/compose.restart", { cardId: "place-1", service: "api" }],
    ["rollback box --release r-41", "/op/compose.rollback", { cardId: "place-1", releaseTag: "r-41" }],
    ["op state.read --passkey", "/op/passkey/state.read", {}],
    ["logs box --plugin compose --tail 1", "/op/compose.logs", { cardId: "place-1", tail: 1 }],
  ] as const)("preserves the requested arguments for %s", async (command, path, input) => {
    const result = await invoke(executable, command);
    expect(result.code, result.stderr).toBe(3);
    // The map says which card the name box means, before the call.
    const reads = ["/op/deploy.context", "/op/state.read"];
    expect(result.calls.filter((call) => !reads.includes(call.path))).toMatchObject([{ path, input }]);
  });

  it("keeps repeated tool arguments", async () => {
    const result = await invoke(executable, "tool call card.move --arg cardId=box --arg toRoomId=home");
    expect(result.code, result.stderr).toBe(0);
    expect(result.calls).toMatchObject([
      {
        path: "/mcp",
        input: {
          method: "tools/call",
          params: { name: "card.move", arguments: { cardId: "box", toRoomId: "home" } },
        },
      },
    ]);
  });

  it.each([{ argv: ["df", "-h"] }, { argv: ["echo", "--as-machine", "--help", "--", "two words"] }])(
    "passes $argv through after --",
    async ({ argv }) => {
      const result = await invoke(executable, ["run", "box", "--", ...argv]);
      expect(result.code, result.stderr).toBe(3);
      expect(result.calls).toMatchObject([
        { path: "/op/state.read" },
        { path: "/op/exec.run", input: { cardId: "place-1", argv } },
      ]);
    },
  );
});

it.each([
  "state --as-machine --socket /other.sock",
  "inspect --as-machine --data /other",
  "plugins --data /other --socket /other.sock",
  "run box echo --as-machine",
  "ssh box echo --as-machine",
  "vault run personal echo --as-machine",
  "help --bogus",
  "help deploy --json",
  "--as-machine --bogus",
  "help -- deploy",
  "--server https://example.invalid join example",
])("rejects %s before daemon dispatch", async (line) => {
  const result = await invoke([binary], line, "invalid");
  expect(result.code, result.stderr).toBe(2);
  expect(result.calls).toEqual([]);
});

it.each(["--as-machine state --as-machine", "--as-machine deploy --as-machine"])(
  "the daemon rejects duplicate identity flags before routing %s",
  async (command) => {
    const result = await invoke([binary], command, "offline");
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain("--as-machine");
  },
);

it("refuses BUN_BE_BUN=1 because the trimmed daemon drops the Bun CLI", () => {
  const result = spawnSync(binary, ["-e", "console.log('ran')"], {
    encoding: "utf8",
    env: { ...isolatedEnv(folder), BUN_BE_BUN: "1" },
    cwd: folder,
    timeout: 20_000,
  });
  expect(result.status).not.toBe(0);
  expect(result.stdout).not.toContain("ran");
});
