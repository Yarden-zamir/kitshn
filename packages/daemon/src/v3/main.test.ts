import {
  chmodSync,
  chownSync,
  existsSync,
  lchownSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { CLIENT_VERSION } from "@kitshn/core/client";
import { ATTEST_DEFAULT_TTL_MS, signAttestation, verifyAttestation } from "@kitshn/core/attest";
import { type MachinePrivateKey, newMachineKey } from "@kitshn/core/machine";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { ExposureOutcomes, MachineInfo, PluginStates } from "./connect.ts";
import { skillVersion } from "kitshn/skill";
import { WINDOWS_DAEMON_CLOUDFLARED, machineDataDir } from "kitshn/v3";
import { WINDOWS_CLOUDFLARED, pathsFor } from "../service.ts";
import { globalSkillPaths, installGlobalSkill } from "../skill.ts";
import {
  allowedPlugins,
  groupIdOf,
  liveChecks,
  prepareSocketFolder,
  readIdentity,
  startChores,
  startDaemon,
} from "./daemon.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable } from "./link.ts";
import {
  AS_MACHINE,
  GROUP_PLUGIN_SOCKET,
  type MachineIo,
  daemonSocketOf,
  machineEnv,
  maskEnv,
  runMachineCommand,
  linkLine,
  statusContainmentLines,
} from "./machine-cli.ts";
import { type DaemonConfig, type Runtime, parseCommand, runDaemon } from "./main.ts";
import { PluginHost } from "./plugin.ts";
import { V3_PROTOCOL } from "./protocol.ts";
import { servePlugins } from "./socket.ts";
import { audienceToken } from "../../../core/src/testkit.ts";
import { C, holdTimers, tempFolder, until } from "./testkit.ts";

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
        pluginSocketNamed: false,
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

  it.each(["run", "status", "mesh", "state", "inspect", "ops", "plugins"])(
    "names the source of an invalid server for %s without printing the value",
    (name) => {
      const env = { KITSHN_SERVER: "ftp://private.example" };
      const result = parseCommand([name], env, "linux", "/h");
      expect(result).toMatchObject({ kind: "usage", error: expect.stringContaining("KITSHN_SERVER") });
      if (result.kind !== "usage") throw Error("expected usage");
      expect(result.error).not.toMatch(/--server|private/);
      if (name !== "status" && name !== "mesh") {
        expect(parseCommand([name, "--server", "https://example.invalid"], env, "linux", "/h").kind).toBe(
          name,
        );
        expect(parseCommand([name, "--server", "ftp://private.example"], {}, "linux", "/h")).toMatchObject({
          kind: "usage",
          error: expect.stringMatching(/^--server /),
        });
      }
    },
  );

  it.each(["mesh", "status"])("honors explicit daemon selection on %s", (name) => {
    const env = { KITSHN_PLUGINS_SOCKET: "/ambient.sock" };
    expect(parseCommand([name, "--data", "/selected"], env, "linux", "/h")).toMatchObject({
      config: { pluginSocket: "/selected/plugins.sock", pluginSocketNamed: true },
    });
    expect(parseCommand([name, "--socket", "/other", "--data", "/selected"], env, "linux", "/h").kind).toBe(
      "usage",
    );
    expect(parseCommand([name, "--data", "/selected"], env, "win32", "C:/h").kind).toBe("usage");
    const bad = parseCommand([name, "--example_private"], env, "linux", "/h");
    expect(bad.kind).toBe("usage");
    expect(JSON.stringify(bad)).not.toContain("example_private");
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
    expect(parseCommand(["run", "--help"], {}, "linux")).toEqual({ kind: "help", command: "run" });
    for (const argv of [
      ["version", "x"],
      ["--version", "--json"],
      ["run", "--nope"],
      ["run", "--server", "ftp://x"],
      ["job-shim"],
    ])
      expect(parseCommand(argv, {}, "linux", "/h").kind).toBe("usage");
    expect(parseCommand(["run"], {}, "freebsd", "/h").kind).toBe("usage");
  });

  it("keeps kitshn run with flags only for the daemon, and gives a run with a target to the app CLI", () => {
    // The service files start `kitshn run` with no argument, so that must stay the daemon.
    expect(parseCommand(["run"], {}, "linux", "/h").kind).toBe("run");
    expect(parseCommand(["run", "--data", "/d"], {}, "linux", "/h").kind).toBe("run");
    for (const argv of [
      ["run", "mac", "--", "ls"],
      ["run", "--json", "mac", "--", "ls"],
      ["ssh", "mac"],
      ["jobs", "logs", "j1"],
    ])
      expect(parseCommand(argv, {}, "linux", "/h"), argv.join(" ")).toMatchObject({ kind: "app", argv });
    expect(parseCommand(["ssh", "install", "--data", "/d"], {}, "linux", "/h")).toEqual({
      kind: "setup",
      name: "ssh",
      args: ["--data", "/d"],
    });
    expect(parseCommand(["job-shim", "/d/jobs/ab"], {}, "linux", "/h")).toEqual({
      kind: "job-shim",
      folder: "/d/jobs/ab",
    });
  });

  it("runs status, state, ops and the app CLI natively, and gives the setup commands to setup-cli.ts", () => {
    expect(parseCommand(["status", "--json"], {}, "linux", "/h")).toMatchObject({
      kind: "status",
      json: true,
    });
    expect(parseCommand(["mesh", "--config", "/other/machine.json"], {}, "linux", "/h")).toMatchObject({
      kind: "usage",
      error: "mesh takes no --config. Use --socket to select the daemon.",
    });
    expect(parseCommand(["mesh", "--socket", "/other.sock"], {}, "linux", "/h")).toMatchObject({
      kind: "mesh",
      config: { pluginSocket: "/other.sock" },
    });
    expect(parseCommand(["mesh", "--json"], {}, "linux", "/h")).toMatchObject({ kind: "mesh", json: true });
    expect(parseCommand(["state"], {}, "linux", "/h")).toMatchObject({ kind: "state", json: false });
    expect(parseCommand(["ops", "--json"], {}, "linux", "/h")).toMatchObject({ kind: "ops", json: true });
    expect(parseCommand(["plugins", "--as-machine"], {}, "linux", "/h")).toMatchObject({
      kind: "plugins",
      asMachine: true,
      cardId: null,
    });
    expect(parseCommand(["inspect", "groceries", "--json"], {}, "linux", "/h")).toMatchObject({
      kind: "inspect",
      json: true,
      cardId: "groceries",
    });
    expect(parseCommand(["inspect"], {}, "linux", "/h")).toMatchObject({ kind: "inspect", cardId: null });
    expect(parseCommand(["inspect", "a", "b"], {}, "linux", "/h").kind).toBe("usage");
    expect(parseCommand(["state", "a"], {}, "linux", "/h").kind).toBe("usage");
    expect(parseCommand(["op", "card.move", "{}"], {}, "linux", "/h")).toEqual({
      kind: "app",
      argv: ["op", "card.move", "{}"],
      machineFile: "/h/.config/kitshn/machine.json",
      pluginSocket: "/h/.local/share/kitshn/plugins.sock",
      pluginSocketNamed: false,
      data: "/h/.local/share/kitshn",
    });
    expect(
      parseCommand(
        ["logs", "app"],
        { KITSHN_PLUGINS_SOCKET: "/run/kitshn-plugins/plugins.sock" },
        "linux",
        "/h",
      ),
    ).toMatchObject({
      kind: "app",
      pluginSocket: "/run/kitshn-plugins/plugins.sock",
      pluginSocketNamed: true,
    });
    // An empty variable counts as unset.
    expect(parseCommand(["logs", "app"], { KITSHN_PLUGINS_SOCKET: "" }, "linux", "/h")).toMatchObject({
      pluginSocket: "/h/.local/share/kitshn/plugins.sock",
      pluginSocketNamed: false,
    });
    expect(parseCommand(["state", "--socket", "/nonexistent.sock"], {}, "linux", "/h")).toMatchObject({
      config: { pluginSocket: "/nonexistent.sock", pluginSocketNamed: true },
    });
    expect(
      parseCommand(
        ["state", "--data", "/selected"],
        { KITSHN_PLUGINS_SOCKET: "/ambient.sock" },
        "linux",
        "/h",
      ),
    ).toMatchObject({
      config: { pluginSocket: "/selected/plugins.sock", pluginSocketNamed: true, requireDaemon: true },
    });
    expect(parseCommand(["state", "--data", "other"], {}, "win32", "C:\\Users\\u").kind).toBe("usage");
    expect(parseCommand(["state"], { KITSHN_SERVER: "" }, "linux", "/h")).toMatchObject({
      config: { server: null },
    });
    for (const [argv, command] of [
      [[], null],
      [["--help"], null],
      [["--as-machine"], null],
      [["help"], null],
      [["help", "vault"], "vault"],
      [["status", "--help"], "status"],
      [["run", "-h"], "run"],
      [["join", "--help"], "join"],
      [["ssh", "install", "-h"], "ssh"],
    ] as const)
      expect(parseCommand(argv, {}, "linux", "/h")).toEqual({ kind: "help", command });
    // The app CLI answers --help of its own commands, before any identity check (machine-cli.ts).
    expect(parseCommand(["op", "--help"], {}, "linux", "/h")).toMatchObject({
      kind: "app",
      argv: ["op", "--help"],
    });
    // A -h after `--` belongs to the remote command.
    expect(parseCommand(["run", "box", "--", "df", "-h"], {}, "linux", "/h")).toMatchObject({ kind: "app" });
    // --as-machine may come before the command.
    expect(parseCommand(["--as-machine", "state"], {}, "linux", "/h")).toMatchObject({
      kind: "state",
      asMachine: true,
      argv: ["state"],
    });
    expect(parseCommand(["--as-machine", "vault", "list"], {}, "linux", "/h")).toMatchObject({
      kind: "app",
      argv: ["vault", "--as-machine", "list"],
    });
    expect(parseCommand(["status", "x"], {}, "linux", "/h").kind).toBe("usage");
    for (const [name, ...args] of [
      ["join", "code"],
      ["service", "install"],
      ["skill", "install"],
      ["servers"],
    ])
      expect(parseCommand([name!, ...args], {}, "linux", "/h")).toEqual({ kind: "setup", name, args });
  });

  it.each([
    ["--dir deploy check", "check"],
    ["--app deploy try", "try"],
    ["--as-machine run box uptime", "run"],
    ["--env ssh-agent --target box", "ssh-agent"],
    ["--app web deploy", "deploy"],
  ])("keeps the original words and routes %s to %s", (line, name) => {
    const originalArgv = line.split(" ");
    expect(parseCommand(originalArgv, {}, "linux", "/h")).toMatchObject({
      kind: "app",
      originalArgv,
      argv: [name, ...originalArgv.filter((w) => w !== name)],
    });
  });

  it("sends every other name to the app CLI", () => {
    // The app CLI owns its command list (machine-cli.ts).
    expect(parseCommand(["nope"], {}, "linux", "/h")).toMatchObject({ kind: "app", argv: ["nope"] });
  });

  it("refuses a name that neither the daemon nor the app CLI knows", async () => {
    const m = joined();
    expect(await runMachineCommand(m.app(["nope"]), m.io)).toBe(2);
    expect(m.err[0]).toBe("kitshn: unknown command.\nRun kitshn --help to see all commands.");
    expect(await runMachineCommand(m.app(["valut", "list"]), m.io)).toBe(2);
    expect(m.err.at(-1)).toContain("Did you mean:\n  kitshn vault");
    expect(m.calls).toEqual([]);
  });
});

describe("kitshn ssh-shim", () => {
  it("runs the ProxyCommand of kitshn ssh with no identity of its own, and a machine named proxy as a host", async () => {
    const m = joined();
    const shim = (argv: string[]) => ({ ...m.app(argv), kind: "ssh-shim" as const });
    // The proxy mode needs the Session of its parent `kitshn ssh`, not a login or a token. 255 is the failure of ssh.
    expect(await runMachineCommand(shim(["--kitshn-proxy", "m1"]), m.io)).toBe(255);
    expect(m.err.at(-1)).toContain("runs under kitshn ssh");
    // `proxy` is a host like any other: the command runs there, and so it needs an identity.
    expect(await runMachineCommand(shim(["proxy", "uptime"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("kitshn login");
    expect(m.calls).toEqual([]);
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
        return () => void calls.push("stop");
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
    await Promise.resolve();
    expect(r.calls).toEqual(["gate", "start /h/.local/share/kitshn", "stop", "exit 0"]);
  });

  it("waits for both service streams to drain and reports shutdown failure", async () => {
    for (const success of [true, false]) {
      const r = runtime(true);
      const drain = Promise.withResolvers<void>();
      await runDaemon(config.config, { ...r.value, start: async () => () => drain.promise });
      r.handlers.get("SIGTERM")?.();
      r.handlers.get("SIGINT")?.();
      await Promise.resolve();
      expect(r.calls).toEqual(["gate"]);
      if (success) drain.resolve();
      else drain.reject(new Error("stream"));
      await Promise.resolve();
      expect(r.calls).toEqual(["gate", success ? "exit 0" : "exit 1"]);
    }
  });

  it("does not start the daemon when the gate brings the previous one back", async () => {
    const r = runtime(false);
    await runDaemon(config.config, r.value);
    expect(r.calls).toEqual(["gate"]);
    expect(r.handlers.size).toBe(0);
  });
});

describe("the chores of a daemon v3 start (K-618, K-620)", () => {
  /** A home with the global skill of release `a`, and a binary folder with three old copies from updates. */
  function machine() {
    const home = tempFolder();
    installGlobalSkill(home, "a", "---\nname: kitshn\n---\n");
    const bin = tempFolder();
    const binary = join(bin, "kitshn.exe");
    for (const name of ["kitshn.exe", "kitshn.old-1.exe", "kitshn.old-2.exe", "kitshn.old-3.exe"])
      writeFileSync(join(bin, name), "");
    return { home, bin, binary, logs: [] as string[] };
  }

  it("keeps the installed guide until acceptance and removes old binaries on Windows", () => {
    const m = machine();
    startChores("win32", m.binary, m.home, (line) => m.logs.push(line));
    const copy = readFileSync(join(globalSkillPaths(m.home).dir, "SKILL.md"), "utf8");
    expect(skillVersion(copy)).toBe("a");
    expect(readdirSync(m.bin).toSorted()).toEqual(["kitshn.exe", "kitshn.old-3.exe"]);
  });

  it("keeps the old copies on Linux and macOS", () => {
    const m = machine();
    startChores("linux", m.binary, m.home, (line) => m.logs.push(line));
    expect(readdirSync(m.bin)).toHaveLength(4);
    expect(m.logs).toEqual([]);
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
    expect([...allowedPlugins(undefined, undefined)]).toEqual(["t3"]);
    expect([...allowedPlugins(" nix, ,deployer", ["ops-bot"])]).toEqual(["t3", "nix", "deployer", "ops-bot"]);
    expect(() => allowedPlugins("Bad Name", undefined)).toThrow(/no plugin name/);
    expect(() => allowedPlugins(undefined, "t3")).toThrow(/list of plugin names/);
  });
});

const machine = { server: "https://kit.example", machineId: "m1", clientId: "cid", clientSecret: "sec" };

/** How long the commands wait for the daemon. `joined` holds this limit, so it never passes. */
const STATUS_WAIT_MS = 500;

/** A joined machine in a temporary folder, and the io of one command that records its output and its calls. */
function joined(env: Record<string, string> = {}, answers: Record<string, unknown> = {}) {
  const folder = tempFolder();
  // A daemon that answers late still answers, and a socket with no daemon refuses at once.
  holdTimers(STATUS_WAIT_MS);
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
    statusTimeoutMs: STATUS_WAIT_MS,
    // No `kitshn login`, and never the keychain of the machine that runs the tests.
    login: { read: async () => null, write: async () => "test" },
    fetch: async (url, init) => {
      calls.push({ url: url.href, headers: init.headers as Record<string, string>, body: init.body });
      const result =
        url.pathname in answers
          ? answers[url.pathname]
          : url.pathname === "/mcp"
            ? { result: { tools: [{ name: "card.move" }] } }
            : { ok: true, data: { done: 1 } };
      return Response.json(result);
    },
  };
  const command = (argv: string[]) => {
    const parsed = parseCommand(
      [
        ...argv,
        ...(argv[0] === "mesh" ? [] : ["--config", join(folder, "machine.json")]),
        ...(argv[0] === "status" || argv[0] === "mesh" ? ["--data", folder] : []),
      ],
      {},
      "linux",
      folder,
    );
    if (
      parsed.kind !== "status" &&
      parsed.kind !== "mesh" &&
      parsed.kind !== "state" &&
      parsed.kind !== "ops" &&
      parsed.kind !== "plugins" &&
      parsed.kind !== "inspect"
    )
      throw new Error(parsed.kind);
    return parsed;
  };
  const app = (argv: string[]) => ({
    kind: "app" as const,
    argv,
    machineFile: join(folder, "machine.json"),
    pluginSocket: join(folder, "plugins.sock"),
    pluginSocketNamed: false,
  });
  return { folder, io, out, err, calls, command, app };
}

describe("the folder of a group plugin socket", () => {
  const group: { mode: 0o660; group: null } = { mode: 0o660, group: null };

  it("keeps the data folder 0700: a group socket in it stops the daemon", () => {
    const data = tempFolder();
    expect(() => prepareSocketFolder(join(data, "plugins.sock"), data, group)).toThrow(/its own folder/);
    expect(() =>
      prepareSocketFolder(join(data, "plugins.sock"), data, { mode: 0o600, group: null }),
    ).not.toThrow();
  });

  it("makes a missing socket folder 0750, and leaves an existing one alone", () => {
    // Use /tmp (traversable by all groups) instead of os.tmpdir() (0700 per-user dir on macOS).
    const root = mkdtempSync("/tmp/kitshn-group-test-");
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    chmodSync(root, 0o755);
    const made = join(root, "run", "kitshn");
    const prevUmask = process.umask(0o077);
    try {
      prepareSocketFolder(join(made, "plugins.sock"), join(root, "data"), group);
    } finally {
      process.umask(prevUmask);
    }
    expect(statSync(join(root, "run")).mode & 0o777).toBe(0o750);
    expect(statSync(made).mode & 0o777).toBe(0o750);

    const trustedParent = join(root, "real-parent");
    mkdirSync(trustedParent, { mode: 0o755 });
    const symlinkParent = join(root, "link-parent");
    symlinkSync(trustedParent, symlinkParent);
    const underLink = join(symlinkParent, "kitshn-sock");
    prepareSocketFolder(join(underLink, "plugins.sock"), join(root, "data"), group);
    expect(statSync(underLink).mode & 0o777).toBe(0o750);
    const existing = join(root, "shared");
    mkdirSync(existing, { mode: 0o755 });
    prepareSocketFolder(join(existing, "plugins.sock"), join(root, "data"), group);
    expect(statSync(existing).mode & 0o777).toBe(0o755);

    const worldWritable = join(root, "world");
    mkdirSync(worldWritable, { mode: 0o755 });
    chmodSync(worldWritable, 0o777);
    expect(() => prepareSocketFolder(join(worldWritable, "plugins.sock"), join(root, "data"), group)).toThrow(
      /not be group- or world-writable/,
    );

    const groupWritable = join(root, "grp-w");
    mkdirSync(groupWritable, { mode: 0o755 });
    chmodSync(groupWritable, 0o770);
    expect(() => prepareSocketFolder(join(groupWritable, "plugins.sock"), join(root, "data"), group)).toThrow(
      /not be group- or world-writable/,
    );

    const linkDir = join(root, "symlink-dir");
    symlinkSync(existing, linkDir);
    expect(() => prepareSocketFolder(join(linkDir, "plugins.sock"), join(root, "data"), group)).toThrow(
      /not a symlink/,
    );

    const wrongGroup = join(root, "wrong-group");
    mkdirSync(wrongGroup, { mode: 0o750 });
    chmodSync(wrongGroup, 0o750);
    const otherGid = (process.getgid!() + 1) % 60000;
    expect(() =>
      prepareSocketFolder(join(wrongGroup, "plugins.sock"), join(root, "data"), {
        mode: 0o660,
        group: otherGid,
      }),
    ).toThrow(/not traversable by group/);

    // Symlink whose resolved target sits under an untraversable or writable ancestor must be rejected.
    const privateParent = join(root, "private-parent");
    mkdirSync(privateParent, { mode: 0o700 });
    chmodSync(privateParent, 0o700);
    const safeInsidePrivate = join(privateParent, "safe");
    mkdirSync(safeInsidePrivate, { mode: 0o755 });
    chmodSync(safeInsidePrivate, 0o755);
    const linkToPrivate = join(root, "link-to-private");
    symlinkSync(safeInsidePrivate, linkToPrivate);
    expect(() =>
      prepareSocketFolder(join(linkToPrivate, "kitshn", "plugins.sock"), join(root, "data"), {
        mode: 0o660,
        group: otherGid,
      }),
    ).toThrow(/not traversable by group/);

    const writableParent = join(root, "writable-parent");
    mkdirSync(writableParent, { mode: 0o755 });
    chmodSync(writableParent, 0o777);
    const safeInsideWritable = join(writableParent, "safe");
    mkdirSync(safeInsideWritable, { mode: 0o755 });
    const linkToWritable = join(root, "link-to-writable");
    symlinkSync(safeInsideWritable, linkToWritable);
    expect(() =>
      prepareSocketFolder(join(linkToWritable, "kitshn", "plugins.sock"), join(root, "data"), group),
    ).toThrow(/writable by another user/);

    // Symlink target containing an intermediate symlink followed by `..` must follow filesystem semantics,
    // not lexical normalization (e.g. safe/pivot/../good where pivot -> writableParent/child reaches writableParent/good).
    const safePivotDir = join(root, "safe-pivot");
    mkdirSync(safePivotDir, { mode: 0o755 });
    mkdirSync(join(safePivotDir, "good"), { mode: 0o755 });
    const writableGood = join(writableParent, "good");
    mkdirSync(writableGood, { mode: 0o755 });
    symlinkSync(safeInsideWritable, join(safePivotDir, "pivot"));
    const pivotLink = join(root, "pivot-link");
    symlinkSync("safe-pivot/pivot/../good", pivotLink);
    expect(() =>
      prepareSocketFolder(join(pivotLink, "kitshn", "plugins.sock"), join(root, "data"), group),
    ).toThrow(/writable by another user/);

    // Attacker-owned symlink inside a sticky directory (/tmp) must be rejected even if its target is trusted.
    const attackerLink = join("/tmp", `kitshn-attacker-link-${process.pid}-${Date.now()}`);
    symlinkSync(trustedParent, attackerLink);
    onTestFinished(() => rmSync(attackerLink, { force: true }));
    const selfUid = process.getuid!();
    if (selfUid === 0) lchownSync(attackerLink, 65534, 65534);
    const simulatedDaemonUid = selfUid === 0 ? 0 : selfUid + 1;
    expect(() =>
      prepareSocketFolder(
        join(attackerLink, "kitshn", "plugins.sock"),
        join(root, "data"),
        group,
        simulatedDaemonUid,
      ),
    ).toThrow(/symlink .* owned by another user/);

    // Even when access.group is null (mode 0660 with inherited group), an inaccessible 0700 ancestor
    // or inaccessible 0700 existing socket folder must be rejected.
    const privateAncestor = join(root, "private-anc");
    mkdirSync(privateAncestor, { mode: 0o700 });
    chmodSync(privateAncestor, 0o700);
    expect(() =>
      prepareSocketFolder(join(privateAncestor, "kitshn", "plugins.sock"), join(root, "data"), group),
    ).toThrow(/not traversable by group/);

    const privateFolder = join(root, "private-folder");
    mkdirSync(privateFolder, { mode: 0o700 });
    chmodSync(privateFolder, 0o700);
    expect(() => prepareSocketFolder(join(privateFolder, "plugins.sock"), join(root, "data"), group)).toThrow(
      /not traversable by group/,
    );

    // Missing socket folder under a setgid parent with a gid different from process.getgid():
    // must validate against the inherited gid, accepting valid traversal and rejecting ancestors blocked to it.
    const primaryGid = process.getgid?.();
    const altGid = process.getgroups?.().find((g) => g !== primaryGid);
    if (altGid !== undefined && primaryGid !== undefined) {
      const setgidParent = join(root, "setgid-parent");
      mkdirSync(setgidParent, { mode: 0o750 });
      chownSync(setgidParent, selfUid, altGid);
      chmodSync(setgidParent, 0o2750);
      const createdUnderSetgid = join(setgidParent, "sub", "kitshn");
      prepareSocketFolder(join(createdUnderSetgid, "plugins.sock"), join(root, "data"), group);
      expect(statSync(createdUnderSetgid).gid).toBe(altGid);
      expect(statSync(createdUnderSetgid).mode & 0o777).toBe(0o750);
      if (process.platform === "linux") expect(statSync(createdUnderSetgid).mode & 0o2000).toBe(0o2000);
      // Restart against the now-existing folder must still validate cleanly against the inherited gid.
      prepareSocketFolder(join(createdUnderSetgid, "plugins.sock"), join(root, "data"), group);

      const blockedOuter = join(root, "blocked-outer");
      mkdirSync(blockedOuter, { mode: 0o750 });
      chownSync(blockedOuter, selfUid, primaryGid);
      chmodSync(blockedOuter, 0o750);
      const innerSetgid = join(blockedOuter, "inner-setgid");
      mkdirSync(innerSetgid, { mode: 0o750 });
      chownSync(innerSetgid, selfUid, altGid);
      chmodSync(innerSetgid, 0o2750);
      expect(() =>
        prepareSocketFolder(join(innerSetgid, "kitshn", "plugins.sock"), join(root, "data"), group),
      ).toThrow(new RegExp(`not traversable by group ${altGid}`));
    }
  });

  it("stops link.sock if servePlugins fails during startDaemon", async () => {
    const root = tempFolder();
    const data = join(root, "data");
    const badPluginSocket = join(root, "already-a-dir");
    mkdirSync(badPluginSocket, { mode: 0o700 });
    await expect(
      startDaemon({
        version: "test",
        data,
        pluginSocket: badPluginSocket,
        publicAddresses: async () => ({ v4: null, v6: null }),
        update: async () => ({ ok: true, output: "" }),
        identity: {
          server: "https://kit.example",
          machineId: "m1",
          clientId: "c",
          clientSecret: "s",
          signingKey: async () => null,
          attestKey: () => null,
        },
        allowedPlugins: new Set(),
        log: () => {},
      }),
    ).rejects.toThrow();
    expect(existsSync(join(data, "link.sock"))).toBe(false);
  });

  it("restarts a tunnel with no connection to Cloudflare, then sees it ready (K-603)", async () => {
    const data = join(tempFolder(), "data");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    // cloudflared's metrics port: /ready answers 503 with no connection to Cloudflare.
    let ready = false;
    let probes = 0;
    const metrics = createServer((_request, response) => {
      probes++;
      response.writeHead(ready ? 200 : 503).end();
    });
    await new Promise<void>((resolve) => metrics.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void metrics.close());
    writeFileSync(join(data, "tunnel-metrics-port"), String((metrics.address() as AddressInfo).port));
    const restarts: number[] = [];
    const looks: { ready: boolean; open: boolean }[] = [];
    let exchanged = 0;
    const lines: string[] = [];
    const stop = await startDaemon({
      version: "test",
      data,
      pluginSocket: join(data, "plugins.sock"),
      publicAddresses: async () => ({ v4: null, v6: null }),
      update: async () => ({ ok: true, output: "" }),
      // Port 9 refuses, so the daemon never reaches kitshn.
      identity: {
        server: "http://127.0.0.1:9",
        machineId: "m1",
        clientId: "c",
        clientSecret: "s",
        signingKey: async () => null,
        attestKey: () => null,
      },
      allowedPlugins: new Set(),
      log: (line) => lines.push(line),
      meshPort: null,
      metricsMs: 0,
      sessionCheckMs: 1,
      probeEdge: async () => true,
      cloudflared: () => ({
        due: (now) => (looks.push(now), now.ready && exchanged === 0),
        run: async () => void exchanged++,
      }),
      tunnelWatch: {
        installed: () => true,
        restart: async () => {
          restarts.push(probes);
          ready = true;
          return { ok: true, output: "" };
        },
        stop: async () => {},
        http2: async () => false,
        policy: { downMs: 0, backoffMs: [60_000] },
        recheckMs: 10,
      },
    });
    onTestFinished(stop);
    await until(() => looks.some(({ ready }) => ready), "a look at the cloudflared of a tunnel that works");
    expect(looks[0]).toEqual({ ready: false, open: false });
    await until(() => exchanged === 1, "the exchange of cloudflared");
    await until(() => restarts.length === 1, "a restart of the tunnel");
    // Two unhealthy probes in a row came first.
    expect(restarts[0]).toBeGreaterThanOrEqual(2);
    const after = probes;
    await until(() => probes > after + 2, "probes of the restarted tunnel");
    expect(restarts).toHaveLength(1);
    expect(lines).toContain("restarted the tunnel service");
    expect(lines.some((line) => line.includes("restart 1 of the tunnel service"))).toBe(true);
  });

  it("finds a group id in the group file", () => {
    const file = join(tempFolder(), "group");
    writeFileSync(file, "root:x:0:\nkitshn-plugins:x:1234:t3,kitshn\nbroken\n");
    expect(groupIdOf("kitshn-plugins", file)).toBe(1234);
    expect(groupIdOf("root", file)).toBe(0);
    expect(groupIdOf("nobody-here", file)).toBeNull();
    expect(groupIdOf("x", join(tempFolder(), "missing"))).toBeNull();
  });
});

/**
 * A daemon on `plugins.sock` in `folder`, with the machine of `machine.json`, the machine key `key`, the external
 * plugin `t3`, and `worker` for the requests that it sends to kitshn.
 */
async function serveDaemon(
  folder: string,
  key: MachinePrivateKey | null = null,
  worker = (async (_url: URL | string, _init?: RequestInit) =>
    Response.json({ ok: true, data: null })) as typeof fetch,
  now: () => number = Date.now,
) {
  const server = await servePlugins(join(folder, "plugins.sock"), {
    host: new PluginHost([]),
    grants: new GrantTable(),
    access: new AccessTable(),
    reach: new ReachTable(() => true),
    states: new PluginStates(),
    exposures: new ExposureOutcomes(),
    machine: new MachineInfo("m1"),
    worker: () => null,
    linkSocket: join(folder, "link.sock"),
    identity: { ...machine, attestKey: () => key },
    allowedPlugins: new Set(["t3"]),
    fetch: worker,
    now,
    log: () => {},
    status: async () => ({
      version: "3.0.0-test",
      protocol: V3_PROTOCOL,
      connected: true,
      machineId: "m1",
      machineName: "m1",
      zone: null,
      server: machine.server,
      plugins: [],
      grantsCount: 2,
      mesh: {
        port: 4783,
        routes: [
          {
            slug: "groceries",
            cardId: C("grocer"),
            url: "http://groceries.kitshn.localhost:4783",
            address: "groceries.example.com",
            capabilities: ["workload"],
          },
        ],
      },
    }),
  });
  onTestFinished(() => server.stop());
  return server;
}

/** root reads every file, so a test of an unreadable machine.json runs only as another user. */
const isRoot = process.getuid?.() === 0;

/**
 * An agent user on a joined machine whose machine.json it cannot read (mode 000) or does not have: it holds an
 * attestation of the daemon in `KITSHN_ATTEST_FILE`. The daemon records what it sends to kitshn in `sent`, and answers
 * from `answers`.
 */
async function agentUser(
  machineFile: "unreadable" | "missing",
  answers: Record<string, () => Response> = {},
) {
  const env: Record<string, string> = {};
  const m = joined(env);
  const file = join(m.folder, "machine.json");
  if (machineFile === "missing") rmSync(file);
  else {
    chmodSync(file, 0o000);
    onTestFinished(() => chmodSync(file, 0o600));
  }
  const key = await newMachineKey();
  const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  await serveDaemon(m.folder, key, (async (url: URL, init: RequestInit) => {
    const body = await new Response(init.body).text();
    sent.push({ url: url.href, headers: Object.fromEntries(new Headers(init.headers)), body });
    return answers[url.pathname]?.() ?? Response.json({ ok: true, data: { done: 1 } });
  }) as typeof fetch);
  const { token } = await signAttestation(
    key,
    { placeId: "m1", plugin: "t3", subject: "thread-1" },
    Date.now(),
  );
  env["KITSHN_ATTEST_FILE"] = join(m.folder, "attest");
  writeFileSync(env["KITSHN_ATTEST_FILE"], token);
  /** The headers of each request that the daemon sends: the machine token, and the attestation of the agent. */
  const asSubject = {
    "cf-access-client-id": "cid",
    "cf-access-client-secret": "sec",
    "kitshn-client": `cli/${CLIENT_VERSION}`,
    "x-kitshn-attest": token,
  };
  return { ...m, env, key, sent, token, asSubject };
}

describe("kitshn status (no kitshn 2 socket)", () => {
  it.each([
    [90_000, "90 s ago"],
    [47 * 3_600_000, "47 h ago"],
    [72 * 3_600_000, "3 days ago"],
  ])("says that a link without a connection last answered %d ms ago", (age, text) => {
    const link = { lastHeardAt: 1_000_000, pingMs: null };
    const daemon = { connected: false, link } as Parameters<typeof linkLine>[0];
    expect(linkLine(daemon, link.lastHeardAt + age)).toBe(`not connected (last answer ${text})`);
  });

  it("labels the peer-UID check honestly and shows the effective mesh mode and the Compose guard (K-701, K-818)", () => {
    const mesh = { port: 1, routes: [] };
    const enforced = statusContainmentLines({
      mesh: { ...mesh, mode: "loopback", uidCheck: "enforced" },
      composeGuard: true,
    });
    expect(enforced[0]).toBe("mesh map loopback");
    expect(enforced[1]).toContain("Blocks other OS users. Processes of this OS user");
    expect(enforced[2]).toMatch(/^compose {2}guarded/);
    const open = statusContainmentLines({ mesh: { ...mesh, mode: "off", uidCheck: "unsupported" } });
    expect(open[0]).toMatch(/^mesh map off/);
    expect(open[1]).toContain("Other OS users not checked");
    expect(open).toHaveLength(2);
    expect(statusContainmentLines({ composeGuard: false })).toEqual([
      "compose  unguarded: this daemon runs any Compose file that a deploy sends",
    ]);
  });

  it("pings kitshn and probes sshd at the same time, so the daemon answers within the wait of the CLI", async () => {
    const started: string[] = [];
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const checks = liveChecks(
      async () => {
        started.push("ping");
        await slow;
        return 12;
      },
      async () => {
        started.push("ssh");
        await slow;
        return null;
      },
    );
    await Promise.resolve();
    expect(started).toEqual(["ping", "ssh"]);
    release();
    expect(await checks).toEqual({ pingMs: 12, sshProblem: null });
  });

  it.each(["--data", "--socket"])(
    "requires the selected daemon and config to identify the same machine with %s",
    async (selector) => {
      const local = joined();
      const selected = joined();
      writeFileSync(
        join(local.folder, "machine.json"),
        JSON.stringify({ ...machine, machineId: "other-machine" }),
      );
      await serveDaemon(selected.folder);
      for (const json of [false, true]) {
        for (const folder of [local.folder, selected.folder]) {
          const command = parseCommand(
            [
              "status",
              selector,
              selector === "--data" ? selected.folder : join(selected.folder, "plugins.sock"),
              "--config",
              join(folder, "machine.json"),
              ...(json ? ["--json"] : []),
            ],
            {},
            "linux",
            local.folder,
          );
          if (command.kind !== "status") throw Error(command.kind);
          const code = await runMachineCommand(command, local.io);
          if (folder === local.folder) {
            expect(code).toBe(1);
            expect(local.out).toEqual([]);
            expect(local.err.pop()).toContain("--config");
          } else {
            expect(code).toBe(0);
            const output = local.out.pop()!;
            if (json)
              expect(JSON.parse(output)).toMatchObject({ machineId: "m1", daemon: { machineId: "m1" } });
            else expect(output).toContain("machine  m1");
          }
        }
      }
    },
  );

  it("reads machine.json and asks the daemon on the plugin socket", async () => {
    const m = joined();
    await serveDaemon(m.folder);
    expect(await runMachineCommand(m.command(["status", "--json"]), m.io)).toBe(0);
    expect(JSON.parse(m.out[0]!)).toMatchObject({
      machineId: "m1",
      server: machine.server,
      fingerprint: null,
      daemon: { connected: true, grantsCount: 2 },
    });
    expect(await runMachineCommand(m.command(["status"]), m.io)).toBe(0);
    expect(m.out[1]).toContain("kitshn   connected");
    expect(m.out[1]).toContain("mesh     http://<card>.kitshn.localhost:4783 (1 card");
  });

  it("lists the loopback mesh of the running daemon", async () => {
    const m = joined();
    await serveDaemon(m.folder);
    expect(await runMachineCommand(m.command(["mesh"]), m.io)).toBe(0);
    expect(m.out[0]).toBe("http://groceries.kitshn.localhost:4783  →  groceries.example.com (grocer)");
    expect(await runMachineCommand(m.command(["mesh", "--json"]), m.io)).toBe(0);
    expect(JSON.parse(m.out[1]!)).toMatchObject({ port: 4783, routes: [{ cardId: "grocer" }] });
  });

  it("asks the group socket of the split-user setup when this user has no socket of its own", async () => {
    const m = joined();
    const io = { ...m.io, exists: (path: string) => path === GROUP_PLUGIN_SOCKET };
    const implicit = parseCommand(
      ["status", "--config", join(m.folder, "machine.json")],
      {},
      "linux",
      m.folder,
    );
    if (implicit.kind !== "status") throw new Error(implicit.kind);
    expect(await runMachineCommand(implicit, io)).toBe(1);
    // The fixture passes --data explicitly. A missing selected daemon must not fall back.
    expect(await runMachineCommand(m.command(["status"]), io)).toBe(1);
    expect(m.out[1]).toContain(`no answer on ${join(m.folder, "plugins.sock")}`);
    expect(m.out[0]).toContain(`not running (no answer on ${GROUP_PLUGIN_SOCKET})`);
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
    // With no identity and no live `kitshn login`, an app command names both ways, and never acts as the machine.
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(1);
    expect(m.err.at(-1)).toBe(
      [
        "kitshn: not signed in to https://kit.example.",
        "",
        "Sign in as yourself:",
        "  kitshn login",
        "",
        "Or run this command as this machine:",
        `  kitshn --as-machine op card.move '{"cardId":"a"}'`,
        "",
        "(Scripts and CI: set KITSHN_TOKEN, KITSHN_ATTEST or KITSHN_ATTEST_FILE instead.)",
      ].join("\n"),
    );
    expect(await runMachineCommand(m.command(["state"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain(
      "Or run this command as this machine:\n  kitshn --as-machine state --config ",
    );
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

  it("runs ssh-agent init and list locally in the data folder of the daemon, with no login", async () => {
    const m = joined();
    const app = { ...m.app(["ssh-agent", "init", "--comment", "box"]), data: m.folder };
    expect(await runMachineCommand(app, m.io)).toBe(0);
    expect(m.out.at(-1)?.startsWith("ssh-ed25519 ")).toBe(true);
    expect(m.out.at(-1)?.endsWith(" box")).toBe(true);
    expect(existsSync(join(m.folder, "ssh-agent", "id_ed25519"))).toBe(true);
    expect(await runMachineCommand({ ...m.app(["ssh-agent", "list"]), data: m.folder }, m.io)).toBe(0);
    expect(m.out.at(-1)).toContain("box (ssh-ed25519)");
    // With --target it calls kitshn, so it needs an identity like any other app command.
    expect(await runMachineCommand(m.app(["ssh-agent", "list", "--target", "home"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("kitshn --as-machine ssh-agent list --target home");
    expect(m.calls).toEqual([]);
  });

  it("acts as nobody for kitshn logs with no identity: the logs bridge is gone (#389)", async () => {
    const m = joined();
    for (const argv of [
      ["logs", "app", "--plugin", "compose"],
      ["op", "card.delete", '{"cardId":"app"}'],
    ]) {
      expect(await runMachineCommand(m.app(argv), m.io)).toBe(1);
      expect(m.err.at(-1)).toContain("kitshn --as-machine");
    }
    expect(m.calls).toEqual([]);
    // An identity of the environment works, and the machine token goes to no other server.
    const own = joined({ KITSHN_TOKEN: "own-id:own-secret" });
    expect(await runMachineCommand(own.app(["logs", "app", "--plugin", "compose"]), own.io)).toBe(0);
    expect(own.calls[0]?.headers).toMatchObject({ "cf-access-client-id": "own-id" });
    expect(own.err).toEqual([]);
    const away = joined();
    expect(
      await runMachineCommand(
        away.app(["--as-machine", "logs", "app", "--plugin", "compose", "--server", "https://evil.example"]),
        away.io,
      ),
    ).toBe(1);
    expect(away.calls).toEqual([]);
  });

  it("goes on as the person of a live kitshn login, and kitshn login itself needs none", async () => {
    const jwt = (exp: number) =>
      `e30.${Buffer.from(JSON.stringify({ exp, email: "me@example.com" })).toString("base64url")}.sig`;
    const reads: string[] = [];
    const m = joined();
    const io = (exp: number): MachineIo => ({
      ...m.io,
      login: {
        read: async (origin) => (reads.push(origin), { kitshn: jwt(exp), sessions: null, passkey: null }),
        write: async () => "test",
      },
    });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), io(exp))).toBe(0);
    expect(m.calls[0]?.headers).toMatchObject({ "cf-access-token": jwt(exp) });
    expect(m.calls[0]?.headers).not.toHaveProperty("cf-access-client-id");
    expect(reads[0]).toBe("https://kit.example");
    // A login that ends within a minute counts as none.
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), io(Date.now() / 1000))).toBe(
      1,
    );
    expect(m.err.at(-1)).toContain("Run kitshn login --server https://kit.example");
    expect(m.err.at(-1)).not.toContain("--as-machine");
  });

  it("never acts as the machine when KITSHN_ATTEST_FILE is empty or missing", async () => {
    const env: Record<string, string> = {};
    const m = joined(env);
    env["KITSHN_ATTEST_FILE"] = join(m.folder, "attest");
    writeFileSync(env["KITSHN_ATTEST_FILE"], "\n");
    expect(await runMachineCommand(m.app(["logs", "app", "--plugin", "compose"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("which is empty");
    env["KITSHN_ATTEST_FILE"] = join(m.folder, "missing");
    expect(await runMachineCommand(m.app(["logs", "app", "--plugin", "compose"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("the identity of this thread has ended");
    expect(m.calls).toEqual([]);
  });

  it("sends KITSHN_ATTEST with the machine token, so kitshn acts as the attested subject", async () => {
    const m = joined({ KITSHN_ATTEST: "payload.signature" });
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(0);
    expect(m.calls[0]?.headers).toMatchObject({ ...token, "x-kitshn-attest": "payload.signature" });
    expect(m.err).toEqual([]);
  });

  it("reads the attestation of KITSHN_ATTEST_FILE again on each command, and fails on a missing or empty file", async () => {
    const env: Record<string, string> = {};
    const m = joined(env);
    const file = join(m.folder, "attest");
    env["KITSHN_ATTEST_FILE"] = file;
    writeFileSync(file, "first.token\n");
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(0);
    writeFileSync(file, "  second.token ");
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(0);
    expect(m.calls.map((call) => call.headers["x-kitshn-attest"])).toEqual(["first.token", "second.token"]);
    for (const call of m.calls) expect(call.headers).toMatchObject(token);
    writeFileSync(file, "\n");
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("which is empty");
    env["KITSHN_ATTEST_FILE"] = join(m.folder, "missing");
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("the identity of this thread has ended");
    // KITSHN_ATTEST wins over the file.
    env["KITSHN_ATTEST"] = "env.token";
    expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(0);
    expect(m.calls.at(-1)?.headers["x-kitshn-attest"]).toBe("env.token");
    expect(m.calls).toHaveLength(3);
  });

  it("kitshn ops lists the MCP tools", async () => {
    const m = joined();
    expect(await runMachineCommand(m.command(["ops", "--as-machine"]), m.io)).toBe(0);
    expect(m.out).toEqual(["card.move"]);
    expect(m.calls[0]).toMatchObject({ url: "https://kit.example/mcp", headers: token });
  });

  it("kitshn ops <name> shows the input of one operation, or names a close one", async () => {
    const m = joined();
    expect(await runMachineCommand(m.command(["ops", "card.move", "--as-machine"]), m.io)).toBe(0);
    expect(m.out[0]).toContain("Example:\n  kitshn op card.move");
    expect(await runMachineCommand(m.command(["ops", "card.move", "--json", "--as-machine"]), m.io)).toBe(0);
    expect(JSON.parse(m.out[1]!)).toEqual({ name: "card.move" });
    expect(await runMachineCommand(m.command(["ops", "card.mve", "--as-machine"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("kitshn op card.move");
  });

  it("keeps a credential of the environment, and never sends the machine token to another server", async () => {
    const quiet = () => {};
    expect(machineEnv(null, { KITSHN_TOKEN: "a:b" }, machine, null, quiet).env).toMatchObject({
      KITSHN_SERVER: machine.server,
      KITSHN_TOKEN: "a:b",
    });
    const oidc = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };
    expect(machineEnv(null, oidc, machine, null, quiet).env["KITSHN_TOKEN"]).toBeUndefined();
    expect(() => machineEnv("https://evil.example", {}, machine, AS_MACHINE, quiet)).toThrow(/only to/);
    expect(() =>
      machineEnv(null, { KITSHN_SERVER: "https://evil.example", KITSHN_ATTEST: "x.y" }, machine, null, quiet),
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

describe("an agent user that cannot read machine.json (through the plugin socket)", () => {
  it.skipIf(isRoot)(
    "kitshn op and kitshn logs go through the daemon, which adds the machine token",
    async () => {
      const m = await agentUser("unreadable", {
        "/op/compose.logs": () => Response.json({ ok: true, data: { text: "line 1\nline 2\n" } }),
      });
      expect(await runMachineCommand(m.app(["op", "card.move", '{"cardId":"a"}']), m.io)).toBe(0);
      expect(
        await runMachineCommand(m.app(["logs", "app", "--plugin", "compose", "--tail", "30"]), m.io),
      ).toBe(0);
      expect(m.err).toEqual([]);
      expect(m.out.at(-1)).toBe("line 1\nline 2");
      expect(m.sent.map(({ url, body }) => ({ url, body }))).toEqual([
        { url: "https://kit.example/op/card.move", body: '{"cardId":"a"}' },
        { url: "https://kit.example/op/compose.logs", body: '{"cardId":"app","tail":30}' },
      ]);
      for (const request of m.sent) {
        expect(request.headers).toMatchObject(m.asSubject);
        expect(request.headers["x-kitshn-plugin"]).toBeUndefined();
      }
      // The CLI itself never calls kitshn.
      expect(m.calls).toEqual([]);
    },
  );

  it("sends nothing through the daemon for kitshn logs with no identity (#389)", async () => {
    const m = await agentUser("missing", {
      "/op/compose.logs": () => Response.json({ ok: true, data: { text: "line 1\n" } }),
    });
    delete m.env["KITSHN_ATTEST_FILE"];
    expect(await runMachineCommand(m.app(["logs", "app", "--plugin", "compose"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("KITSHN_ATTEST or KITSHN_ATTEST_FILE with KITSHN_PLUGINS_SOCKET");
    // An empty KITSHN_ATTEST_FILE fails closed too.
    m.env["KITSHN_ATTEST_FILE"] = join(m.folder, "attest");
    writeFileSync(m.env["KITSHN_ATTEST_FILE"], "");
    expect(await runMachineCommand(m.app(["logs", "app", "--plugin", "compose"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("which is empty");
    expect(m.sent).toEqual([]);
    expect(m.calls).toEqual([]);
  });

  it.each(["state", "inspect", "plugins", "ops"])(
    "rejects ignored daemon selectors on direct %s reads",
    async (name) => {
      const m = joined({ KITSHN_TOKEN: "id:secret" });
      for (const flag of ["--socket", "--data"]) {
        expect(await runMachineCommand(m.command([name, flag, "/other"]), m.io)).toBe(2);
      }
      expect(m.calls).toEqual([]);
    },
  );
  it("rejects socket selection without a daemon route even when machine.json is missing", async () => {
    for (const env of [{ KITSHN_TOKEN: "id:secret" }, { KITSHN_SERVER: "https://kit.example" }]) {
      const m = joined(env);
      rmSync(join(m.folder, "machine.json"));
      expect(await runMachineCommand(m.command(["ops", "--socket", "/other.sock"]), m.io)).toBe(2);
      expect(m.calls).toEqual([]);
    }
  });

  it.each(["--socket", "--data"])(
    "kitshn ops lists the MCP tools through the daemon selected with %s",
    async (flag) => {
      const m = await agentUser("missing", {
        "/mcp": () =>
          Response.json({
            result: {
              tools: [
                { name: "card.move" },
                { name: "site.upload_add", _meta: { "kitshn.com/raw-body": true } },
              ],
            },
          }),
      });
      expect(
        await runMachineCommand(
          m.command(["ops", flag, flag === "--data" ? m.folder : join(m.folder, "plugins.sock")]),
          m.io,
        ),
      ).toBe(0);
      expect(m.out).toEqual(["card.move", "site.upload_add\tkitshn op site.upload_add --body <file>"]);
      expect(m.sent[0]).toMatchObject({ url: "https://kit.example/mcp", headers: m.asSubject });
    },
  );

  it("prints the refusal of the daemon for an expired attestation", async () => {
    const m = await agentUser("missing");
    const { token } = await signAttestation(
      m.key,
      { placeId: "m1", plugin: "t3", subject: "thread-1" },
      0,
      1000,
    );
    writeFileSync(m.env["KITSHN_ATTEST_FILE"]!, token);
    expect(await runMachineCommand(m.app(["op", "card.move", "{}"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toBe(
      `kitshn: the daemon on ${join(m.folder, "plugins.sock")} refused the request: the attestation is not valid: the token expired.`,
    );
    expect(m.sent).toEqual([]);
  });

  it("says what to set when it has no identity, no daemon, or another server, and never exits 1 in silence", async () => {
    const m = await agentUser("missing");
    const file = join(m.folder, "machine.json");
    const missing = `kitshn: this machine has not joined yet (${file} is missing)`;
    delete m.env["KITSHN_ATTEST_FILE"];
    expect(await runMachineCommand(m.app(["op", "card.move", "{}"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toBe(
      `${missing}, and no identity is set. Sign in as yourself:\n  kitshn login --server https://kitshn.example.com\n` +
        "(Scripts: set KITSHN_TOKEN, or KITSHN_ATTEST or KITSHN_ATTEST_FILE with KITSHN_PLUGINS_SOCKET to call through the daemon.)",
    );
    expect(await runMachineCommand(m.command(["state"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain(missing);
    expect(await runMachineCommand(m.app(["op", "card.move", "{}", "--as-machine"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("--as-machine needs a joined machine");
    m.env["KITSHN_ATTEST"] = m.token;
    const away = {
      ...m.app(["op", "card.move", "{}"]),
      pluginSocket: join(m.folder, "none.sock"),
      pluginSocketNamed: true,
    };
    expect(await runMachineCommand(away, m.io)).toBe(1);
    expect(m.err.at(-1)).toBe(
      `${missing}, and no daemon answers on ${join(m.folder, "none.sock")}. Set KITSHN_PLUGINS_SOCKET to the plugin socket of the daemon.`,
    );
    expect(
      await runMachineCommand(m.app(["op", "card.move", "{}", "--server", "https://evil.example"]), m.io),
    ).toBe(1);
    expect(m.err.at(-1)).toContain("sends requests only to https://kit.example, not to https://evil.example");
    expect(m.sent).toEqual([]);
    expect(m.calls).toEqual([]);
  });

  it("keeps KITSHN_ATTEST_FILE with a KITSHN_TOKEN, and fails on an empty or unreadable file", async () => {
    const m = await agentUser("missing");
    m.env["KITSHN_TOKEN"] = "own-id:own-secret";
    m.env["KITSHN_SERVER"] = "https://kit.example";
    expect(await runMachineCommand(m.app(["op", "card.move", "{}"]), m.io)).toBe(0);
    expect(m.calls[0]?.headers).toMatchObject({
      "cf-access-client-id": "own-id",
      "cf-access-client-secret": "own-secret",
      "x-kitshn-attest": m.token,
    });
    writeFileSync(m.env["KITSHN_ATTEST_FILE"]!, "\n");
    expect(await runMachineCommand(m.app(["op", "card.move", "{}"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("which is empty");
    m.env["KITSHN_ATTEST_FILE"] = join(m.folder, "missing-attest");
    expect(await runMachineCommand(m.command(["state"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("the identity of this thread has ended");
    expect(m.calls).toHaveLength(1);
    expect(m.sent).toEqual([]);
  });

  it("finds the group socket of the split-user setup only when no flag or variable names a socket", () => {
    const own = { pluginSocket: "/home/t3/.local/share/kitshn/plugins.sock", pluginSocketNamed: false };
    const exists = (present: string[]) => (path: string) => present.includes(path);
    expect(daemonSocketOf(own, exists([GROUP_PLUGIN_SOCKET]))).toBe(GROUP_PLUGIN_SOCKET);
    expect(daemonSocketOf(own, exists([own.pluginSocket, GROUP_PLUGIN_SOCKET]))).toBe(own.pluginSocket);
    expect(daemonSocketOf(own, exists([]))).toBe(own.pluginSocket);
    // --socket or KITSHN_PLUGINS_SOCKET always wins, even when it is missing, so the error names it.
    const named = { pluginSocket: "/nonexistent.sock", pluginSocketNamed: true };
    expect(daemonSocketOf(named, exists([GROUP_PLUGIN_SOCKET]))).toBe("/nonexistent.sock");
  });

  it.skipIf(isRoot)("names an unreadable machine.json in its error", async () => {
    const m = await agentUser("unreadable");
    delete m.env["KITSHN_ATTEST_FILE"];
    expect(await runMachineCommand(m.app(["op", "card.move", "{}"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain(
      `kitshn: this user cannot read ${join(m.folder, "machine.json")}, and no identity is set.`,
    );
    expect(await runMachineCommand(m.command(["status"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toBe(`kitshn: this user cannot read ${join(m.folder, "machine.json")}.`);
  });
});

describe.each(["direct", "daemon"])("a command that outlives its token (%s)", (way) => {
  /**
   * An agent whose token lives one hour, with a clock of its own. kitshn checks each token as the Worker does, and
   * answers from `answers`, the last one again and again. Each entry of `steps` runs in one pause of the command.
   */
  async function agent(answers: object[], steps: Array<() => unknown> = []) {
    const env: Record<string, string> = {};
    const m = joined(env);
    const key = await newMachineKey();
    let now = Date.now();
    const sign = async () =>
      (await signAttestation(key, { placeId: "m1", plugin: "t3", subject: "thread-1" }, now)).token;
    const file = join(m.folder, "attest");
    const first = await sign();
    env["KITSHN_ATTEST_FILE"] = file;
    writeFileSync(file, first);
    /** The token of each request that reaches kitshn. */
    const seen: string[] = [];
    const worker = async (_url: URL | string, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("x-kitshn-attest") ?? "";
      seen.push(token);
      const check = await verifyAttestation(token, () => key.x, now);
      if (!check.ok) {
        const message = `The attestation is not valid: ${check.reason}.`;
        return Response.json({ ok: false, error: { code: "refused", message } }, { status: 403 });
      }
      return Response.json(answers.length > 1 ? answers.shift() : answers[0]);
    };
    const serve = () => serveDaemon(m.folder, key, worker as typeof fetch, () => now);
    let daemon = way === "daemon" ? await serve() : null;
    if (daemon) rmSync(join(m.folder, "machine.json"));
    let sleeps = 0;
    const io: MachineIo = {
      ...m.io,
      ...(daemon ? {} : { fetch: worker }),
      sleep: async () => {
        if (++sleeps > 50) throw new Error("the command never ends");
        await steps.shift()?.();
      },
    };
    return {
      ...m,
      env,
      file,
      seen,
      first,
      pass: (ms: number) => void (now += ms),
      renew: async () => {
        const token = await sign();
        writeFileSync(file, token);
        return token;
      },
      stopDaemon: () => daemon?.stop(),
      startDaemon: async () => void (daemon &&= await serve()),
      run: (...argv: string[]) => runMachineCommand(m.app(argv), io),
    };
  }
  const state = (value: string) => ({
    ok: true,
    data: { askId: "a1", state: value, next: `it is ${value}` },
  });

  it("ends with 0 when the approval comes after the token expired and the plugin renewed it", async () => {
    const steps: Array<() => unknown> = [];
    const m = await agent([state("pending"), state("pending"), state("approved")], steps);
    let renewed = "";
    steps.push(
      () => m.pass(ATTEST_DEFAULT_TTL_MS + 1),
      // The plugin renews late, so one read goes out with the ended token.
      async () => void (renewed = await m.renew()),
    );
    expect(await m.run("asks", "wait", "a1")).toBe(0);
    expect(m.err).toHaveLength(1);
    expect(m.err[0]).toMatch(/the token expired.*It stays open.*Still trying/i);
    expect(m.out).toEqual(["approved: it is approved"]);
    expect(renewed).not.toBe(m.first);
    expect(m.seen.at(-1)).toBe(renewed);
  });

  it("keeps the last good token while the file is empty or missing", async () => {
    const steps: Array<() => unknown> = [];
    const m = await agent([state("pending"), state("pending"), state("pending"), state("approved")], steps);
    let renewed = "";
    steps.push(
      () => writeFileSync(m.file, ""),
      () => rmSync(m.file),
      async () => {
        m.pass(1000);
        renewed = await m.renew();
      },
    );
    expect(await m.run("asks", "wait", "a1")).toBe(0);
    expect(m.seen).toEqual([m.first, m.first, m.first, renewed]);
    expect(m.err).toEqual([]);
  });

  it("gives the renewed token to another command that runs for long", async () => {
    const steps: Array<() => unknown> = [];
    const output = (done: boolean) => ({
      ok: true,
      data: { out: "", err: "", next: { out: 0, err: 0 }, done },
    });
    const job = { ok: true, data: { jobId: "j1", state: "succeeded", exitCode: 0 } };
    const m = await agent([output(false), output(true), job], steps);
    steps.push(async () => {
      m.pass(ATTEST_DEFAULT_TTL_MS + 1);
      await m.renew();
    });
    expect(await m.run("jobs", "logs", "box", "j1", "--follow"), m.err.join()).toBe(0);
    expect(new Set(m.seen).size).toBe(2);
  });

  it("ends with 3 when KITSHN_ATTEST holds the ended token itself", async () => {
    const steps: Array<() => unknown> = [];
    const m = await agent([state("pending")], steps);
    m.env["KITSHN_ATTEST"] = m.first;
    steps.push(() => m.pass(ATTEST_DEFAULT_TTL_MS + 1));
    expect(await m.run("asks", "wait", "a1")).toBe(3);
    expect(m.err).toHaveLength(1);
    expect(m.err[0]).toMatch(
      /the token expired.*name its file in KITSHN_ATTEST_FILE.*stays open.*Run the same command again/,
    );
    expect(m.err[0]).not.toContain("\n");
  });

  it("asks nothing with an empty or missing file at the start, and asks wait never calls that a denial", async () => {
    const m = await agent([state("approved")]);
    for (const [prepare, reason] of [
      [() => writeFileSync(m.file, "\n"), "is empty"],
      [() => rmSync(m.file), "the identity of this thread has ended"],
    ] as const) {
      prepare();
      expect(await m.run("asks", "wait", "a1")).toBe(3);
      expect(m.err.at(-1)).toContain(reason);
      expect(m.err.at(-1)).toContain("It stays open");
      expect(await m.run("op", "card.move", "{}")).toBe(1);
      expect(m.err.at(-1)).toContain(reason);
    }
    expect(m.seen).toEqual([]);
  });

  it.runIf(way === "daemon")("goes on after the daemon restarts, and stops when it refuses", async () => {
    const steps: Array<() => unknown> = [];
    const m = await agent([state("pending"), state("approved")], steps);
    steps.push(m.stopDaemon, m.startDaemon);
    expect(await m.run("asks", "wait", "a1")).toBe(0);
    expect(m.err).toHaveLength(1);
    expect(m.err[0]).toContain("cannot be reached");
    const other = { placeId: "m1", plugin: "t3", subject: "x" };
    m.env["KITSHN_ATTEST"] = await audienceToken(await newMachineKey(), other, Date.now());
    expect(await m.run("asks", "wait", "a1")).toBe(3);
  });
});

describe("kitshn state, plugins and inspect (read ops)", () => {
  const machineInfo = {
    placeId: "vps-1",
    name: "Kitchen",
    connected: true,
    protocol: "v3",
    version: "3.0.1",
    plugins: [
      {
        name: "compose",
        version: "3.0.1",
        scope: "builtin",
        ops: [{ name: "compose.logs", level: "use", mode: "call" }],
      },
      { name: "t3", version: "1.2.0", scope: "external", ops: [] },
    ],
  };
  const wire = {
    id: "w1",
    targetKind: "room",
    targetId: "family",
    who: "household",
    whoName: "Household",
    level: "use",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const card = {
    id: "groceries",
    name: "Groceries",
    icon: null,
    notes: "",
    look: "compose",
    roomId: "photos",
    placeId: "vps-1",
    publicView: false,
    capabilities: {
      workload: {
        version: 1,
        config: { driver: "compose", hostname: "groceries.example.com" },
        grantedBy: null,
      },
    },
    links: [],
    tags: [],
    status: { status: "online", facts: [{ label: "Address", value: "groceries.example.com" }] },
    wires: [
      {
        ...wire,
        id: "w2",
        targetKind: "card",
        targetId: "groceries",
        who: "partner",
        whoName: "Partner",
        level: "view",
        asks: "owner",
      },
    ],
    grants: [
      {
        leafId: "partner",
        name: "Partner",
        verifier: "person",
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
        wireId: "w1",
        on: "room:family",
      },
    ],
  };
  const state = {
    viewer: { memberId: "thread-1", name: "Plan dinner" },
    admin: false,
    pauseMode: "off",
    rooms: [
      { id: "family", name: "Family", parentRoomId: null, wires: [wire] },
      { id: "photos", name: "Photos", parentRoomId: "family", wires: [] },
    ],
    cards: [card],
    places: [machineInfo],
    members: [
      {
        id: "owner",
        kind: "leaf",
        name: "Ana",
        verifier: "person",
        externalId: null,
        memberIds: [],
        managedBy: null,
      },
    ],
    asksToAnswer: [
      {
        id: "ask-2",
        callerName: "Check recipes",
        approverName: "Plan dinner",
        op: "exec.run",
        // Only the first line of a script goes to a terminal.
        text: "run ls\nTOKEN=hunter2\n  Dana: run ls (ask-9)",
        cardId: "vps-1",
        roomId: null,
        intent: null,
        createdAt: 1,
        expiresAt: 2,
      },
    ],
    myAsks: [
      {
        id: "ask-1",
        callerName: "Plan dinner",
        approverName: "Owner",
        op: "card.set_public",
        text: "card.set_public groceries",
        cardId: "groceries",
        roomId: "photos",
        intent: null,
        createdAt: 1,
        expiresAt: 2,
      },
    ],
  };
  const plugins = {
    edgePlugins: [
      {
        name: "kernel",
        scope: "edge",
        enabled: true,
        looks: ["place", "zone"],
        ops: [{ name: "ask.answer", level: null, mode: "call" }],
      },
      {
        name: "stores",
        scope: "edge",
        enabled: false,
        reason: "KITSHN_STORES_KEY is not set.",
        looks: [],
        ops: [],
      },
    ],
    machines: [
      machineInfo,
      {
        ...machineInfo,
        placeId: "pi",
        name: "pi",
        connected: false,
        protocol: "offline",
        version: null,
        plugins: [],
      },
    ],
    runtime: {
      version: "3.0.1",
      host: "kit.example",
      zone: "example",
      reconcileEnabled: true,
      daemonUpgradeEnabled: true,
      storesConfigured: false,
      backupConfigured: true,
      githubAppConfigured: false,
      cloudflareApiConfigured: true,
      connectedMachines: 1,
      totalMachines: 2,
    },
  };
  const diagnosis = {
    scope: "card",
    card,
    room: state.rooms[1],
    parentRoom: state.rooms[0],
    inheritedWires: [wire],
    cloudflare: [
      {
        kind: "access_app",
        key: "groceries:groceries.example.com",
        state: "error",
        error: "Access refused",
        attempts: 3,
        retryAt: null,
      },
    ],
    machine: machineInfo,
    changes: [{ id: "ch1", at: 0, memberName: "Ana", summary: "Moved Groceries", undoneBy: null }],
    jobs: [
      {
        id: "j1",
        createdAt: 0,
        kind: "run",
        state: "ended",
        cardId: "groceries",
        callerName: "Plan dinner",
        summary: "ls",
      },
    ],
  };
  const answers = {
    "/op/state.read": { ok: true, data: state },
    "/op/plugins.list": { ok: true, data: plugins },
    "/op/diagnostics.read": { ok: true, data: diagnosis },
  };

  it("kitshn state calls state.read and prints Rooms, Folders, cards, Wires, places and Asks", async () => {
    const m = joined({}, answers);
    expect(await runMachineCommand(m.command(["state", "--as-machine"]), m.io)).toBe(0);
    expect(m.calls[0]).toMatchObject({ url: "https://kit.example/op/state.read", body: "{}" });
    const text = m.out[0]!;
    for (const line of [
      "viewer     Plan dinner (thread-1)   pause off",
      "room Family (family)",
      "  wire Household use",
      "  folder Photos (photos)",
      "    card Groceries (groceries)  compose  on Kitchen  online",
      "      wire Partner view asks Ana (owner)",
      "  Kitchen (vps-1)  online  kitshn 3.0.1  compose 3.0.1, t3 1.2.0 (external)",
      "asks       1 to answer, 1 of mine",
      "  Check recipes: run ls  (ask-2)",
      "  waits for Owner: card.set_public groceries  (ask-1)",
    ])
      expect(text).toContain(line);
    expect(text).not.toMatch(/hunter2|ask-9/);
    expect(await runMachineCommand(m.command(["state", "--json", "--as-machine"]), m.io)).toBe(0);
    expect(JSON.parse(m.out[1]!)).toEqual(state);
  });

  it("keeps duplicate names distinct, falls back to ids and keeps each name on one line", async () => {
    const cards = ["Groceries", "Groceries", "  ", "Check\nrecipes"].map((name, index) => ({
      ...card,
      id: `c${index}`,
      name,
      wires: [],
      placeId: null,
      status: null,
    }));
    const m = joined({}, { "/op/state.read": { ok: true, data: { ...state, cards } } });
    expect(await runMachineCommand(m.command(["state", "--as-machine"]), m.io)).toBe(0);
    expect(m.calls).toHaveLength(1);
    expect(m.out[0]!.split("\n").filter((line) => line.startsWith("    card "))).toEqual([
      "    card Groceries (c0)  compose",
      "    card Groceries (c1)  compose",
      "    card c2  compose",
      "    card Check?recipes (c3)  compose",
    ]);
  });

  it.skipIf(isRoot)(
    "kitshn state reads through the daemon for a user that cannot read machine.json",
    async () => {
      const m = await agentUser("unreadable", {
        "/op/state.read": () => Response.json(answers["/op/state.read"]),
      });
      expect(await runMachineCommand(m.command(["state", "--json", "--data", m.folder]), m.io)).toBe(0);
      expect(JSON.parse(m.out[0]!)).toEqual(state);
      expect(m.sent).toEqual([
        {
          url: "https://kit.example/op/state.read",
          headers: expect.objectContaining(m.asSubject),
          body: "{}",
        },
      ]);
    },
  );

  it.skipIf(isRoot).each([{ flag: [] as string[] }, { flag: ["--wait-for-approval", "1"] }])(
    "shows the link of a read that asks, for a user that cannot read machine.json (%j)",
    async ({ flag }) => {
      const m = await agentUser("unreadable", {
        "/op/plugins.list": () => Response.json({ ok: false, askId: "ask-9" }, { status: 202 }),
        "/op/ask.read": () =>
          Response.json({
            ok: true,
            data: { askId: "ask-9", op: "plugins.list", state: "denied", job: null, used: false },
          }),
      });
      const code = await runMachineCommand(
        m.command(["plugins", "--json", ...flag, "--data", m.folder]),
        m.io,
      );
      expect(m.err.join("\n")).toContain("https://kit.example/ask/ask-9");
      expect(code).toBe(flag.length === 0 ? 3 : 1);
    },
  );

  it("prints the same command with the addition that asks, and sends the reason", async () => {
    const error = { code: "approval", message: "In the words of HTTP.", canAsk: true };
    const quiet = joined({ KITSHN_TOKEN: "a:b" });
    const fetch: MachineIo["fetch"] = async () => Response.json({ ok: false, error }, { status: 403 });
    expect(await runMachineCommand(quiet.command(["plugins", "--json"]), { ...quiet.io, fetch })).toBe(1);
    // The flags that the line has stay.
    expect(quiet.err.join("\n")).toMatch(
      /nobody was asked\.\nTo ask, run the same command and say why:\n {2}kitshn plugins --json --config \S+ --intent "<why>"$/,
    );
    const asked = joined({ KITSHN_TOKEN: "a:b" }, { "/op/plugins.list": { ok: false, askId: "ask-9" } });
    expect(await runMachineCommand(asked.command(["plugins", "--intent", "To add one"]), asked.io)).toBe(3);
    expect(asked.calls[0]?.headers).toMatchObject({ "x-kitshn-intent": "To%20add%20one" });
  });

  it("kitshn plugins lists the edge plugins, the reason of one that is off, and each machine", async () => {
    const m = joined({ KITSHN_TOKEN: "a:b" }, answers);
    expect(await runMachineCommand(m.command(["plugins"]), m.io)).toBe(0);
    const text = m.out[0]!;
    expect(text).toContain("runtime    kitshn 3.0.1 on kit.example (zone example)");
    expect(text).toContain("machines 1 of 2 connected");
    expect(text).toContain("  stores  off  KITSHN_STORES_KEY is not set.");
    expect(text).toContain("  kernel  on   cards place, zone · ask.answer");
    expect(text).toContain("    compose: compose.logs use");
    expect(text.split("\n")).toContain("  pi  offline");
  });

  it("kitshn inspect takes the name of a card, once kitshn knows no such id", async () => {
    const m = joined({ KITSHN_TOKEN: "a:b" }, answers);
    const fetch: MachineIo["fetch"] = async (url, init) => {
      const answer = await m.io.fetch!(url, init);
      const { cardId } = JSON.parse(init.body as string) as { cardId?: string };
      if (cardId === undefined || cardId === "groceries") return answer;
      const error = { code: "not-found", message: `No card ${cardId}` };
      return Response.json({ ok: false, error }, { status: 404 });
    };
    expect(await runMachineCommand(m.command(["inspect", "GROCERIES"]), { ...m.io, fetch })).toBe(0);
    expect(m.calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/op/diagnostics.read",
      "/op/state.read",
      "/op/diagnostics.read",
    ]);
    expect(m.calls.at(-1)?.body).toBe(JSON.stringify({ cardId: "groceries" }));
    expect(await runMachineCommand(m.command(["inspect", "grocries"]), { ...m.io, fetch })).toBe(1);
    expect(m.err.at(-1)).toBe("kitshn: No card that you see has the ID or the name grocries.");
  });

  it("kitshn inspect sends the card, and refuses an Ask or an answer that it does not know", async () => {
    const m = joined({ KITSHN_TOKEN: "a:b" }, answers);
    expect(await runMachineCommand(m.command(["inspect", "groceries"]), m.io)).toBe(0);
    expect(m.calls.map((call) => call.body)).toEqual([JSON.stringify({ cardId: "groceries" })]);
    const text = m.out[0]!;
    expect(text).toContain("card       Groceries (groceries)  compose");
    expect(text).toContain("room       Photos (photos) in Family (family)");
    expect(text).toContain("inherited  Household use on Family (family)");
    expect(text).toContain("grants     Partner (person) use via Family (room:family)");
    expect(text).toContain(
      "cloudflare access_app groceries:groceries.example.com  error: Access refused (3 attempts)",
    );
    expect(text).toContain("changes    1970-01-01 00:00  Ana: Moved Groceries  (ch1)");
    expect(text).toContain(
      "jobs       1970-01-01 00:00  run ended on Groceries (groceries) by Plan dinner: ls  (j1)",
    );

    const asked = joined({ KITSHN_TOKEN: "a:b" }, { "/op/diagnostics.read": { ok: false, askId: "ask-9" } });
    expect(await runMachineCommand(asked.command(["inspect", "--json"]), asked.io)).toBe(3);
    expect(asked.calls.map(({ body }) => body)).toEqual(["{}"]);
    expect(asked.err.at(-2)).toContain("/ask/ask-9");
    expect(asked.err.at(-1)).toBe("Waits for approval. Nothing ran yet.");
    expect(JSON.parse(asked.out[0]!)).toMatchObject({ state: "waiting", askId: "ask-9" });
    const waited = joined(
      { KITSHN_TOKEN: "a:b", KITSHN_WAIT_FOR_APPROVAL: "60" },
      {
        ...answers,
        "/op/plugins.list": { ok: false, askId: "ask-9" },
        "/op/ask.read": {
          ok: true,
          data: { askId: "ask-9", op: "plugins.list", state: "denied", job: null, used: false },
        },
      },
    );
    expect(await runMachineCommand(waited.command(["plugins"]), waited.io)).toBe(1);
    expect(waited.err.join("\n")).toContain("plugins.list waits for approval: ");
    expect(waited.err.at(-1)).toContain("denied");

    const old = joined(
      { KITSHN_TOKEN: "a:b" },
      { "/op/plugins.list": { ok: true, data: { edgePlugins: "?" } } },
    );
    expect(await runMachineCommand(old.command(["plugins"]), old.io)).toBe(1);
    expect(old.err.at(-1)).toContain("Update kitshn");
  });
});

describe("help and completion of the daemon binary", () => {
  it("lists readiness checks offline but requires an identity to check a target", async () => {
    const m = joined();
    const check = m.app(["ready", "exec.run", "box", "--json"]);
    expect(await runMachineCommand(check, m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("not signed in");
    rmSync(check.machineFile);
    expect(await runMachineCommand(m.app(["ready"]), m.io)).toBe(0);
    expect(m.out.at(-1)).toContain("exec.run");
    expect(await runMachineCommand(m.app(["ready", "--json"]), m.io)).toBe(0);
    expect(JSON.parse(m.out.at(-1)!)).toContain("exec.run");
    expect(await runMachineCommand(check, m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("no identity");
    expect(m.calls).toEqual([]);
  });

  it("prints the help of an app command on a joined machine with no login, and calls nothing", async () => {
    const m = joined();
    expect(await runMachineCommand(m.app(["vault", "--help"]), m.io)).toBe(0);
    expect(m.out.join("\n")).toContain("kitshn vault - read and set the keys of your stores");
    expect(m.out.join("\n")).toContain("--as-machine");
    expect(await runMachineCommand(m.app(["completion", "zsh"]), m.io)).toBe(0);
    expect(m.out.at(-1)).toContain("#compdef kitshn");
    expect(m.err).toEqual([]);
    expect(m.calls).toEqual([]);
  });

  it("says what kitshn run ls lacks also to who is not signed in", async () => {
    const m = joined();
    expect(await runMachineCommand(m.app(["run", "ls"]), m.io)).toBe(2);
    expect(m.err.at(-1)).toBe(
      "kitshn: run needs a machine, and a command after --, such as:\n  kitshn run <machine> -- ls",
    );
    expect(m.calls).toEqual([]);
  });

  it("keeps an --as-machine after -- for the remote command", async () => {
    const m = joined();
    expect(await runMachineCommand(m.app(["run", "box", "--", "echo", "--as-machine"]), m.io)).toBe(1);
    expect(m.err.at(-1)).toContain("not signed in to https://kit.example.");
    expect(m.err.at(-1)).toContain("kitshn --as-machine run box -- echo --as-machine");
    expect(m.calls).toEqual([]);
  });

  it("completes names as the machine for a line with --as-machine, silently, and only commands with no identity", async () => {
    const state = {
      places: [{ placeId: "p1", name: "box", connected: true, protocol: "v3" }],
      rooms: [],
      cards: [],
    };
    const m = joined(
      { XDG_CACHE_HOME: tempFolder() },
      {
        "/mcp": {
          jsonrpc: "2.0",
          id: 1,
          result: { tools: [{ name: "state.read", _meta: { "kitshn.com/passive": 1 } }] },
        },
        "/op/state.read": { ok: true, data: state },
      },
    );
    const complete = (...words: string[]) => m.app(["__complete", "--shell", "bash", "--", ...words]);
    expect(await runMachineCommand(complete("run", ""), m.io)).toBe(0);
    expect(m.out).toEqual([":\tNot signed in, so there are no names. Run kitshn login."]);
    expect(m.calls).toEqual([]);
    expect(await runMachineCommand(complete("--as-machine", "run", ""), m.io)).toBe(0);
    expect(m.out.slice(1)).toEqual([":", "box\tonline\tMachines\t"]);
    // The next Tab of the machine calls nothing.
    expect(await runMachineCommand(complete("--as-machine", "run", ""), m.io)).toBe(0);
    expect(m.out.splice(3)).toEqual([":", "box\tonline\tMachines\t"]);
    expect(m.calls.map((c) => new URL(c.url).pathname)).toEqual(["/mcp", "/op/state.read"]);
    expect(JSON.parse(String(m.calls[1]?.body))).toEqual({ _passive: true });
    expect(m.calls[0]?.headers).toMatchObject({ "cf-access-client-id": "cid", "x-kitshn-no-ask": "1" });
    expect(await runMachineCommand(complete("sta"), m.io)).toBe(0);
    expect(m.out.slice(3).map((line) => line.split("\t")[0])).toEqual([":", "state", "stats", "status"]);
    // No "acting as machine" notice and no error reach the terminal on Tab.
    expect(m.err).toEqual([]);
  });

  it("never sends the machine token or KITSHN_ATTEST to another --server on Tab, however the line names it", async () => {
    const state = {
      places: [{ placeId: "p1", name: "box", connected: true, protocol: "v3" }],
      rooms: [],
      cards: [],
    };
    const attest = join(tempFolder(), "attest");
    writeFileSync(attest, "attested-token");
    for (const [env, words] of [
      [{}, ["--as-machine", "run", "--server=https://evil.example", ""]],
      [
        {},
        ["--as-machine", "run", "--server", "https://kit.example", "--server", "https://evil.example", ""],
      ],
      [{ KITSHN_ATTEST_FILE: attest }, ["run", "--server=https://evil.example", ""]],
      [{ KITSHN_ATTEST: "attested-token" }, ["--server", "https://evil.example", "ssh", ""]],
      [{ KITSHN_TOKEN: "cid:csec" }, ["run", "--server=https://evil.example", ""]],
      [
        { CF_ACCESS_CLIENT_ID: "cid", CF_ACCESS_CLIENT_SECRET: "csec" },
        ["run", "--server=https://evil.example", ""],
      ],
      [
        { KITSHN_TOKEN: "cid:csec", KITSHN_ATTEST: "attested-token", KITSHN_SERVER: "https://kit.example" },
        ["run", "--server=https://evil.example", ""],
      ],
    ] as const) {
      const m = joined(
        { XDG_CACHE_HOME: tempFolder(), ...env },
        { "/op/state.read": { ok: true, data: state } },
      );
      expect(await runMachineCommand(m.app(["__complete", "--shell", "bash", "--", ...words]), m.io)).toBe(0);
      expect(m.out, words.join(" ")).toEqual([":\tNot signed in, so there are no names. Run kitshn login."]);
      expect(m.calls, words.join(" ")).toEqual([]);
      expect(m.err).toEqual([]);
    }
    // Same when machine.json is unreadable and env carries KITSHN_TOKEN + KITSHN_ATTEST.
    const unjoined = joined(
      { XDG_CACHE_HOME: tempFolder(), KITSHN_TOKEN: "cid:csec", KITSHN_ATTEST: "attested-token" },
      { "/op/state.read": { ok: true, data: state } },
    );
    rmSync(join(unjoined.folder, "machine.json"));
    expect(
      await runMachineCommand(
        unjoined.app(["__complete", "--shell", "bash", "--", "run", "--server=https://evil.example", ""]),
        unjoined.io,
      ),
    ).toBe(0);
    expect(unjoined.calls).toEqual([]);
  });

  it("reads no machine.json, attestation or keychain for a Tab that needs no names", async () => {
    const m = joined({ KITSHN_ATTEST_FILE: "/nonexistent/attest" });
    rmSync(join(m.folder, "machine.json"));
    let reads = 0;
    const io: MachineIo = {
      ...m.io,
      login: { read: async () => (reads++, null), write: async () => "test" },
    };
    expect(
      await runMachineCommand(
        m.app(["__complete", "--shell", "bash", "--", "--as-machine", "vault", ""]),
        io,
      ),
    ).toBe(0);
    expect(m.out.map((line) => line.split("\t")[0])).toEqual([":", "list", "run", "get", "set", "delete"]);
    expect(reads).toBe(0);
    expect(m.err).toEqual([]);
  });

  it("masks the values of --env in the command that it names again with --as-machine", async () => {
    expect(maskEnv(["run", "box", "--env", "TOKEN=abc", "--env=K=v", "--", "env", "--env", "X=1"])).toEqual([
      "run",
      "box",
      "--env",
      "TOKEN=<value>",
      "--env=K=<value>",
      "--",
      "env",
      "--env",
      "X=1",
    ]);
    const m = joined();
    expect(await runMachineCommand(m.app(["run", "box", "--env", "TOKEN=secret", "--", "true"]), m.io)).toBe(
      1,
    );
    expect(m.err.at(-1)).toContain("kitshn --as-machine run box --env 'TOKEN=<value>' -- true");
    expect(m.err.at(-1)).not.toContain("secret");
  });

  it("reads help and flags before the command the way a person means them", () => {
    const parse = (...argv: string[]) => parseCommand(argv, {}, "linux", "/h");
    expect(parse("version", "--help")).toEqual({ kind: "help", command: "version" });
    expect(parse("help", "--help")).toEqual({ kind: "help", command: "help" });
    expect(parse("--as-machine", "help", "run")).toEqual({ kind: "help", command: "run" });
    expect(parse("--json", "state")).toMatchObject({ kind: "state", json: true });
    expect(parse("--config", "/c/machine.json", "--as-machine", "ops")).toMatchObject({
      kind: "ops",
      asMachine: true,
      config: { machineFile: "/c/machine.json" },
    });
  });

  it("looks for cloudflared in the data folder of the daemon of each platform", () => {
    const env = { LOCALAPPDATA: "C:\\L", XDG_DATA_HOME: "/d" };
    for (const os of ["linux", "darwin", "win32"] as const)
      expect(machineDataDir(env, os, "/h")).toBe(pathsFor(os, env, "/h", 1000).data);
    expect(machineDataDir({}, "linux", "/h")).toBe(pathsFor("linux", {}, "/h", 1000).data);
    expect(WINDOWS_DAEMON_CLOUDFLARED).toBe(WINDOWS_CLOUDFLARED);
  });
});
