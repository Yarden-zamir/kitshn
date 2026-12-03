import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { PluginStates } from "./connect.ts";
import { allowedPlugins, readIdentity } from "./daemon.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { type MachineIo, machineEnv, runMachineCommand } from "./machine-cli.ts";
import { type DaemonConfig, type Runtime, parseCommand, runDaemon } from "./main.ts";
import { PluginHost } from "./plugin.ts";
import { V3_PROTOCOL } from "./protocol.ts";
import { servePlugins } from "./socket.ts";
import { tempFolder } from "./testkit.ts";

describe("the command of a daemon v3 start", () => {
  it("defaults to the paths of kitshn 2, so a machine updated across the cutover keeps its identity", () => {
    expect(parseCommand(["run"], {}, "linux", "/home/u")).toEqual({
      kind: "run",
      config: {
        os: "linux",
        data: "/home/u/.local/share/kitshn",
        machineFile: "/home/u/.config/kitshn/machine.json",
        keyFile: "/home/u/.config/kitshn/machine.key",
        server: null,
        pluginSocket: "/home/u/.local/share/kitshn/plugins.sock",
      },
    });
  });

  it("takes flags over the environment, and the key next to the machine file", () => {
    const command = parseCommand(
      [
        "run",
        "--data",
        "/d",
        "--config",
        "/c/m.json",
        "--server",
        "https://a.example",
        "--socket",
        "/s.sock",
      ],
      { KITSHN_SERVER: "https://b.example", KITSHN_PLUGINS_SOCKET: "/env.sock" },
      "darwin",
      "/Users/u",
    );
    expect(command).toMatchObject({
      config: { data: "/d", keyFile: "/c/machine.key", server: "https://a.example", pluginSocket: "/s.sock" },
    });
    expect(
      parseCommand(
        ["run"],
        { KITSHN_SERVER: "https://b.example", KITSHN_PLUGINS_SOCKET: "/env.sock" },
        "linux",
        "/h",
      ),
    ).toMatchObject({ config: { server: "https://b.example", pluginSocket: "/env.sock" } });
  });

  it("never reads the kitshn 2 socket of KITSHN_LOCAL_SOCKET as the plugin socket", () => {
    expect(
      parseCommand(["status"], { KITSHN_LOCAL_SOCKET: "/run/kitshn.sock" }, "linux", "/h"),
    ).toMatchObject({
      kind: "status",
      config: { pluginSocket: "/h/.local/share/kitshn/plugins.sock" },
    });
  });

  it("uses Windows paths on Windows", () => {
    expect(
      parseCommand(["run", "--config", "C:\\k\\machine.json"], {}, "win32", "C:\\Users\\u"),
    ).toMatchObject({
      config: { keyFile: "C:\\k\\machine.key", pluginSocket: "\\\\.\\pipe\\kitshn-plugins" },
    });
  });

  it("answers version, with JSON on request, and refuses a run that it cannot start", () => {
    expect(parseCommand(["version"], {}, "linux")).toEqual({ kind: "version", json: false });
    expect(parseCommand(["--version"], {}, "linux")).toEqual({ kind: "version", json: false });
    expect(parseCommand(["version", "--json"], {}, "linux")).toEqual({ kind: "version", json: true });
    expect(parseCommand(["run", "--help"], {}, "linux")).toEqual({ kind: "help", app: false });
    for (const argv of [
      ["version", "x"],
      ["--version", "--json"],
      ["run", "extra"],
      ["run", "--nope"],
      ["run", "--server", "ftp://x"],
    ])
      expect(parseCommand(argv, {}, "linux", "/h").kind).toBe("usage");
    expect(parseCommand(["run"], {}, "freebsd", "/h").kind).toBe("usage");
  });

  it("runs status, state, ops and the app CLI natively, and gives the kitshn 2 commands to the kitshn 2 CLI", () => {
    expect(parseCommand(["status", "--json"], {}, "linux", "/h")).toMatchObject({
      kind: "status",
      json: true,
    });
    expect(parseCommand(["state"], {}, "linux", "/h")).toMatchObject({ kind: "state", json: false });
    expect(parseCommand(["ops", "--json"], {}, "linux", "/h")).toMatchObject({ kind: "ops", json: true });
    expect(parseCommand(["op", "card.move", "{}"], {}, "linux", "/h")).toEqual({
      kind: "app",
      argv: ["op", "card.move", "{}"],
      machineFile: "/h/.config/kitshn/machine.json",
    });
    for (const argv of [[], ["--help"], ["status", "--help"], ["run", "-h"]])
      expect(parseCommand(argv, {}, "linux", "/h")).toEqual({ kind: "help", app: false });
    expect(parseCommand(["op", "--help"], {}, "linux", "/h")).toEqual({ kind: "help", app: true });
    expect(parseCommand(["rotate-key"], {}, "linux", "/h").kind).toBe("fail");
    expect(parseCommand(["status", "x"], {}, "linux", "/h").kind).toBe("usage");
    for (const argv of [["join", "code"], ["rekey", "code"], ["service", "install"], ["provider"]])
      expect(parseCommand(argv, {}, "linux", "/h")).toEqual({ kind: "cli" });
  });
});

describe("the start of a daemon v3", () => {
  const config = parseCommand(["run"], {}, "linux", "/h");
  if (config.kind !== "run") throw new Error("the test config does not parse");

  function runtime(gate: boolean) {
    const calls: Array<string> = [];
    const handlers = new Map<string, () => void>();
    const value: Runtime = {
      gate: async () => (calls.push("gate"), gate),
      start: async (started: DaemonConfig) => {
        calls.push(`start ${started.data}`);
        return () => calls.push("stop");
      },
      onSignal: (signal, handler) => void handlers.set(signal, handler),
      exit: (code) => void calls.push(`exit ${code}`),
      log: () => {},
    };
    return { value, calls, handlers };
  }

  it("runs the update gate before the daemon, and stops it on a signal once", async () => {
    const r = runtime(true);
    await runDaemon(config.config, r.value);
    expect(r.calls).toEqual(["gate", "start /h/.local/share/kitshn"]);
    r.handlers.get("SIGTERM")?.();
    r.handlers.get("SIGINT")?.();
    expect(r.calls).toEqual(["gate", "start /h/.local/share/kitshn", "stop", "exit 0"]);
  });

  it("does not start the daemon when the gate brings the previous one back", async () => {
    const r = runtime(false);
    await runDaemon(config.config, r.value);
    expect(r.calls).toEqual(["gate"]);
    expect(r.handlers.size).toBe(0);
  });
});

describe("the identity of the machine (K-602, K-1708)", () => {
  const secrets = { server: "https://kit.example", machineId: "m1", clientId: "c", clientSecret: "s" };

  it("reads the join secrets, with no key before the first key, and a server that overrides", () => {
    const folder = tempFolder();
    const machineFile = join(folder, "machine.json");
    const keyFile = join(folder, "machine.key");
    writeFileSync(machineFile, JSON.stringify(secrets));
    expect(readIdentity({ machineFile, keyFile, server: null })).toMatchObject(secrets);
    expect(readIdentity({ machineFile, keyFile, server: "http://localhost:8787" }).server).toBe(
      "http://localhost:8787",
    );
  });

  it("stops on a missing or broken file", () => {
    const folder = tempFolder();
    const machineFile = join(folder, "machine.json");
    const keyFile = join(folder, "machine.key");
    expect(() => readIdentity({ machineFile, keyFile, server: null })).toThrow(/not joined/);
    writeFileSync(machineFile, JSON.stringify({ ...secrets, clientSecret: 7 }));
    expect(() => readIdentity({ machineFile, keyFile, server: null })).toThrow(/no clientSecret/);
    writeFileSync(machineFile, JSON.stringify(secrets));
    writeFileSync(keyFile, JSON.stringify({ kty: "OKP" }));
    expect(() => readIdentity({ machineFile, keyFile, server: null })).toThrow(/no Ed25519 key/);
  });
});

describe("the external plugins that may register", () => {
  it("adds the names of KITSHN_ALLOWED_PLUGINS and machine.json to the defaults, and stops on a bad name", () => {
    expect([...allowedPlugins(undefined, undefined)]).toEqual(["t3", "claude-proxy"]);
    expect([...allowedPlugins(" nix, ,deployer", ["ops-bot"])]).toEqual([
      "t3",
      "claude-proxy",
      "nix",
      "deployer",
      "ops-bot",
    ]);
    expect(() => allowedPlugins("Bad Name", undefined)).toThrow(/no plugin name/);
    expect(() => allowedPlugins(undefined, "t3")).toThrow(/list of plugin names/);
  });
});

const machine = { server: "https://kit.example", machineId: "m1", clientId: "cid", clientSecret: "sec" };

/** A joined machine in a temporary folder, and the io of one command that records its output and its calls. */
function joined(env: Record<string, string> = {}) {
  const folder = tempFolder();
  writeFileSync(join(folder, "machine.json"), JSON.stringify(machine));
  const out: string[] = [];
  const err: string[] = [];
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const io: MachineIo = {
    version: "3.0.0-test",
    env,
    cwd: folder,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    statusTimeoutMs: 500,
    fetch: async (url, init) => {
      calls.push({ url: url.href, headers: init.headers as Record<string, string>, body: init.body });
      const result =
        url.pathname === "/mcp"
          ? { result: { tools: [{ name: "card.move" }] } }
          : { ok: true, data: { done: 1 } };
      return Response.json(result);
    },
  };
  const command = (argv: string[]) => {
    const parsed = parseCommand(
      [...argv, "--config", join(folder, "machine.json"), "--data", folder],
      {},
      "linux",
      folder,
    );
    if (parsed.kind !== "status" && parsed.kind !== "state" && parsed.kind !== "ops")
      throw new Error(parsed.kind);
    return parsed;
  };
  const app = (argv: string[]) => ({ kind: "app" as const, argv, machineFile: join(folder, "machine.json") });
  return { folder, io, out, err, calls, command, app };
}

describe("kitshn status (no kitshn 2 socket)", () => {
  it("reads machine.json and asks the daemon on the plugin socket", async () => {
    const m = joined();
    const server = await servePlugins(join(m.folder, "plugins.sock"), {
      host: new PluginHost([]),
      grants: new GrantTable(),
      access: new AccessTable(),
      reach: new ReachTable(),
      states: new PluginStates(),
      worker: () => null,
      linkSocket: join(m.folder, "link.sock"),
      identity: {
        server: "https://kit.example",
        machineId: "m1",
        clientId: "c",
        clientSecret: "s",
        attestKey: () => null,
      },
      allowedPlugins: new Set<string>(),
      log: () => {},
      status: () => ({
        version: "3.0.0-test",
        protocol: V3_PROTOCOL,
        connected: true,
        machineId: "m1",
        server: machine.server,
        plugins: [],
        grantsCount: 2,
      }),
    });
    onTestFinished(() => server.stop());
    expect(await runMachineCommand(m.command(["status", "--json"]), m.io)).toBe(0);
    expect(JSON.parse(m.out[0]!)).toMatchObject({
      machineId: "m1",
      server: machine.server,
      fingerprint: null,
      daemon: { connected: true, grantsCount: 2 },
    });
    expect(await runMachineCommand(m.command(["status"]), m.io)).toBe(0);
    expect(m.out[1]).toContain("kitshn   connected");
  });

  it("exits 1 when no daemon answers, and when the machine has not joined", async () => {
    const m = joined();
    expect(await runMachineCommand(m.command(["status"]), m.io)).toBe(1);
    expect(m.out[0]).toContain("daemon   not running");
    const empty = tempFolder();
    const command = parseCommand(["status", "--config", join(empty, "machine.json")], {}, "linux", empty);
    if (command.kind !== "status") throw new Error(command.kind);
    expect(await runMachineCommand(command, m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("has not joined");
  });
});

describe("the commands that call kitshn on a joined machine", () => {
  const token = { "cf-access-client-id": "cid", "cf-access-client-secret": "sec" };

  it("acts as the machine only with --as-machine, and says so on stderr", async () => {
    const m = joined();
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain(
      "Set KITSHN_ATTEST, KITSHN_TOKEN, or pass --as-machine to act as this machine.",
    );
    expect(await runMachineCommand(m.command(["state"]), m.io)).toBe(1);
    expect(m.calls).toEqual([]);
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}', "--as-machine"]), m.io)).toBe(
      0,
    );
    expect(await runMachineCommand(m.app(["--as-machine", "logs", "app", "--plugin", "compose"]), m.io)).toBe(
      0,
    );
    expect(m.calls.map((call) => call.url)).toEqual([
      "https://kit.example/op/card.move",
      "https://kit.example/op/compose.logs",
    ]);
    for (const call of m.calls) expect(call.headers).toMatchObject(token);
    expect(m.err.at(-1)).toBe("kitshn: acting as machine m1 (--as-machine)");
  });

  it("sends KITSHN_ATTEST with the machine token, so kitshn acts as the attested subject", async () => {
    const m = joined({ KITSHN_ATTEST: "payload.signature" });
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(0);
    expect(m.calls[0]?.headers).toMatchObject({ ...token, "x-kitshn-attest": "payload.signature" });
    expect(m.err).toEqual([]);
  });

  it("kitshn ops lists the MCP tools", async () => {
    const m = joined();
    expect(await runMachineCommand(m.command(["ops", "--as-machine"]), m.io)).toBe(0);
    expect(m.out).toEqual(["card.move"]);
    expect(m.calls[0]).toMatchObject({ url: "https://kit.example/mcp", headers: token });
  });

  it("keeps a credential of the environment, and never sends the machine token to another server", async () => {
    const quiet = () => {};
    expect(machineEnv(null, { KITSHN_TOKEN: "a:b" }, machine, false, quiet)).toMatchObject({
      KITSHN_SERVER: machine.server,
      KITSHN_TOKEN: "a:b",
    });
    const oidc = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };
    expect(machineEnv(null, oidc, machine, false, quiet)["KITSHN_TOKEN"]).toBeUndefined();
    expect(() => machineEnv("https://evil.example", {}, machine, true, quiet)).toThrow(/only to/);
    expect(() =>
      machineEnv(
        null,
        { KITSHN_SERVER: "https://evil.example", KITSHN_ATTEST: "x.y" },
        machine,
        false,
        quiet,
      ),
    ).toThrow(/only to/);
    const m = joined();
    expect(
      await runMachineCommand(
        m.app(["op", "card.move", "--as-machine", "--server", "https://evil.example"]),
        m.io,
      ),
    ).toBe(1);
    expect(m.calls).toEqual([]);
  });

  it("takes no --as-machine on run and status", () => {
    expect(parseCommand(["status", "--as-machine"], {}, "linux", tempFolder())).toMatchObject({
      kind: "usage",
    });
  });
});
