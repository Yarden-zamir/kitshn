import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readIdentity } from "./daemon.ts";
import { type DaemonConfig, type Runtime, parseCommand, runDaemon } from "./main.ts";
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
        pluginSocket: null,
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
      { KITSHN_SERVER: "https://b.example", KITSHN_LOCAL_SOCKET: "/env.sock" },
      "darwin",
      "/Users/u",
    );
    expect(command).toMatchObject({
      config: { data: "/d", keyFile: "/c/machine.key", server: "https://a.example", pluginSocket: "/s.sock" },
    });
    expect(
      parseCommand(
        ["run"],
        { KITSHN_SERVER: "https://b.example", KITSHN_LOCAL_SOCKET: "/env.sock" },
        "linux",
        "/h",
      ),
    ).toMatchObject({ config: { server: "https://b.example", pluginSocket: "/env.sock" } });
  });

  it("uses Windows paths on Windows", () => {
    expect(
      parseCommand(["run", "--config", "C:\\k\\machine.json"], {}, "win32", "C:\\Users\\u"),
    ).toMatchObject({
      config: { keyFile: "C:\\k\\machine.key" },
    });
  });

  it("answers version, with JSON on request, and refuses a run that it cannot start", () => {
    expect(parseCommand(["version"], {}, "linux")).toEqual({ kind: "version", json: false });
    expect(parseCommand(["--version"], {}, "linux")).toEqual({ kind: "version", json: false });
    expect(parseCommand(["version", "--json"], {}, "linux")).toEqual({ kind: "version", json: true });
    expect(parseCommand(["run", "--help"], {}, "linux")).toEqual({ kind: "help" });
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

  it("gives every other command to the kitshn 2 CLI, with its own flags, so the binary replaces kitshn 2", () => {
    for (const argv of [[], ["--help"], ["provider"], ["expose", "3000", "--name", "x"], ["status"]])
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
    expect(readIdentity({ machineFile, keyFile, server: null })).toEqual({ ...secrets, key: null });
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
