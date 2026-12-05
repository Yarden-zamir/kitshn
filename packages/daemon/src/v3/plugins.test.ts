import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccessTable, GrantTable } from "./grants.ts";
import { PluginHost, type StreamSink } from "./plugin.ts";
import { gzipSync } from "node:zlib";
import { composePlugin, deployComposeBundle, validateTarGz } from "./plugins/compose.ts";
import { CALL_OUTPUT_MAX_BYTES, STDIN_MAX_BYTES, execPlugin } from "./plugins/exec.ts";
import { localhostPlugin } from "./plugins/localhost.ts";
import { DOOR_SECONDS, portsPlugin } from "./plugins/ports.ts";
import type { Caller } from "./protocol.ts";
import type { Call } from "./testkit.ts";
import { C, fakeRunner, owner, tempFolder } from "./testkit.ts";
import type { Ran } from "./run.ts";

const at = (cardId: string | null, input: unknown, caller: Caller = owner) => ({
  cardId: cardId === null ? null : C(cardId),
  caller,
  input,
});

function collect() {
  const chunks: string[] = [];
  const controller = new AbortController();
  const sink: StreamSink = {
    write: (bytes) => chunks.push(new TextDecoder().decode(bytes)),
    signal: controller.signal,
  };
  return { chunks, sink, controller };
}

/** What `docker compose config --format json` gives: one service sets values of its own, one sets none. */
const CONFIG = {
  name: "shop",
  services: {
    web: { image: "nginx", environment: { OWN: "x", KITSHN_RECIPE: "own-recipe", TOKEN: "own-token" } },
    worker: { image: "worker" },
  },
};

/** A fake runner that answers `docker compose config` with `CONFIG`. */
function composeRunner(answer: (command: string, call: Call) => Partial<Ran> | void = () => {}) {
  return fakeRunner((command, call) =>
    command.includes(" config --format json") ? { stdout: JSON.stringify(CONFIG) } : answer(command, call),
  );
}

/** The Access table of a machine where the Worker pushed the audiences of `cardId`. */
function accessFor(cardId: string) {
  const access = new AccessTable();
  access.replace("team.cloudflareaccess.com", [
    {
      cardId: C(cardId),
      audiences: [
        { aud: "aud-1", passkey: false },
        { aud: "aud-2", passkey: false },
      ],
    },
  ]);
  return access;
}

/** The variables that each service gets from the environment of `docker compose up` (K-822). */
const KITSHN_NAMES = [
  "KITSHN_ACCESS_TEAM_DOMAIN",
  "KITSHN_ACCESS_AUDIENCES",
  "KITSHN_RECIPE",
  "KITSHN_ENVIRONMENT",
  "KITSHN_DEPLOYMENT",
  "KITSHN_SOCKET_DIR",
  "KITSHN_DEFAULT_SOCKET",
  "KITSHN_DATA_DIR",
  "KITSHN_LOG_DIR",
  "KITSHN_PARAMS_FILE",
];

/**
 * Checks the settings that `up` read on stdin: every service takes each variable of `env` from the environment of
 * `up`, so no value is in them, and a value that the service sets itself stays.
 */
function expectInjected(up: Call | undefined, names: readonly string[], secret: string) {
  const env = up?.options?.env ?? {};
  for (const name of names) expect(env[name], name).toBeTruthy();
  const config = JSON.parse(up?.options?.stdin ?? "") as {
    services: Record<string, { environment: Record<string, string | null> }>;
  };
  const fromEnv = Object.fromEntries(Object.keys(env).map((name) => [name, null]));
  expect(config.services["worker"]?.environment).toEqual(fromEnv);
  expect(config.services["web"]?.environment).toEqual({
    ...fromEnv,
    OWN: "x",
    KITSHN_RECIPE: "own-recipe",
    TOKEN: "own-token",
  });
  expect(Object.values(env)).toContain(secret);
  expect(up?.options?.stdin).not.toContain(secret);
}

describe("compose plugin", () => {
  const deployInput = {
    compose: "services:\n  web:\n    image: nginx\n",
    env: { TOKEN: "s3cret" },
    recipeKey: "shop",
    environment: "prod",
    hostname: "app.example.com",
    port: null,
    dump: { service: "db", command: ["sqlite3", "/data/app.db", ".backup /data/dump.db"] },
  };

  it("deploys on a Unix socket by default, gives every service the app's variables, and exposes it", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const host = new PluginHost([composePlugin({ data, runner, access: accessFor("shop") })]);
    const result = (await host.call("compose.deploy", at("shop", deployInput))) as {
      service: { kind: string; path: string };
    };
    expect(result.service.kind).toBe("unix");
    expect(result.service.path.endsWith("/default.sock")).toBe(true);
    const folder = join(data, "apps", "shop");
    expect(calls.map((call) => [call.argv, call.options?.cwd])).toEqual([
      [["docker", "compose", "-p", "shop", "-f", "compose.yaml", "config", "--format", "json"], folder],
      [
        [
          "docker",
          "compose",
          "-p",
          "shop",
          "--project-directory",
          folder,
          "-f",
          "-",
          "up",
          "-d",
          "--remove-orphans",
        ],
        folder,
      ],
    ]);
    // `config` interpolates `${VAR}` lines with the same values that `up` gets.
    expect(calls[0]?.options?.env).toEqual(calls[1]?.options?.env);
    expect(calls[1]?.options?.env).toMatchObject({
      TOKEN: "s3cret",
      KITSHN_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      KITSHN_ACCESS_AUDIENCES: "aud-1,aud-2",
      KITSHN_RECIPE: "shop",
      KITSHN_ENVIRONMENT: "prod",
      KITSHN_DEPLOYMENT: "shop",
      KITSHN_SOCKET_DIR: join(result.service.path, ".."),
      KITSHN_PARAMS_FILE: join(folder, "params.env"),
    });
    expectInjected(calls[1], KITSHN_NAMES, "s3cret");
    expect(statSync(join(folder, "params.env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(data, "apps", "shop", "compose.yaml"), "utf8")).toBe(deployInput.compose);
    expect(readFileSync(join(data, "apps", "shop", "kitshn.json"), "utf8")).not.toContain("s3cret");
    expect(host.exposures()).toEqual([
      { kind: "tunnel", cardId: "shop", hostname: "app.example.com", service: result.service },
    ]);
  });

  it("leaves out the values that it does not have: no Access audiences, and a CLI that sends no recipe", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const host = new PluginHost([composePlugin({ data, runner, access: accessFor("other") })]);
    const { recipeKey: _recipeKey, environment: _environment, ...old } = deployInput;
    await host.call("compose.deploy", at("shop", old));
    const env = calls[1]?.options?.env ?? {};
    for (const name of [
      "KITSHN_ACCESS_TEAM_DOMAIN",
      "KITSHN_ACCESS_AUDIENCES",
      "KITSHN_RECIPE",
      "KITSHN_ENVIRONMENT",
    ])
      expect(env, name).not.toHaveProperty(name);
    expectInjected(calls[1], ["KITSHN_DEPLOYMENT", "KITSHN_DATA_DIR", "TOKEN"], "s3cret");
  });

  it("refuses settings whose service environment is not a map, before `up`", async () => {
    const data = tempFolder();
    const { runner, commands } = fakeRunner((command) =>
      command.includes(" config ")
        ? { stdout: JSON.stringify({ services: { web: { environment: ["A=1"] } } }) }
        : undefined,
    );
    const host = new PluginHost([composePlugin({ data, runner })]);
    await expect(host.call("compose.deploy", at("shop", deployInput))).rejects.toThrow("is not a map");
    expect(commands().some((command) => command.includes(" up "))).toBe(false);
    expect(host.exposures()).toEqual([]);
  });

  it("exposes nothing when `up` fails, and refuses a card id that Docker cannot name", async () => {
    const data = tempFolder();
    const { runner } = composeRunner((command) =>
      command.includes(" up ") ? { code: 1, stderr: "pull failed" } : undefined,
    );
    const host = new PluginHost([composePlugin({ data, runner })]);
    await expect(host.call("compose.deploy", at("shop", deployInput))).rejects.toThrow("pull failed");
    expect(host.exposures()).toEqual([]);
    await expect(host.call("compose.deploy", at("Shop", deployInput))).rejects.toThrow(
      "not a valid Compose project name",
    );
    await expect(
      host.call("compose.deploy", at("shop", { ...deployInput, hostname: "Not A Host" })),
    ).rejects.toThrow();
  });

  it("reads logs, streams live logs and removes the app", async () => {
    const data = tempFolder();
    const { runner, commands } = composeRunner((command) =>
      command.includes(" logs ") ? { stdout: "web | ready\n" } : undefined,
    );
    const host = new PluginHost([composePlugin({ data, runner })]);
    await host.call("compose.deploy", at("shop", { ...deployInput, port: 8080 }));
    expect(host.exposures()[0]).toMatchObject({ service: { kind: "port", port: 8080 } });
    expect(await host.call("compose.logs", at("shop", { tail: 50 }))).toEqual({ text: "web | ready\n" });
    const { chunks, sink } = collect();
    await host.stream("compose.logs_live", at("shop", null), sink);
    expect(chunks).toEqual(["web | ready\n"]);
    await host.call("compose.remove", at("shop", { volumes: false }));
    expect(commands()).toContain("docker compose -p shop down --remove-orphans");
    expect(host.exposures()).toEqual([]);
  });

  it("exposes all hostnames of a multi-hostname compose app and passes KITSHN_DEFAULT_SOCKET", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await host.call(
      "compose.deploy",
      at("climbing", {
        ...deployInput,
        hostname: "climbing.example.com",
        hostnames: ["climbing.example.com", "onion-climbers.com"],
      }),
    );
    expect(calls[0]?.options?.env?.["KITSHN_DEFAULT_SOCKET"]?.endsWith("/default.sock")).toBe(true);
    expect(calls[0]?.options?.env?.["KITSHN_DATA_DIR"]).toBe(join(data, "apps", "climbing", "data"));
    expect(host.exposures().map((e) => (e.kind === "tunnel" ? e.hostname : ""))).toEqual([
      "climbing.example.com",
      "onion-climbers.com",
    ]);
  });

  it("downloads and builds a compose source bundle via /connect/bundle and streams output", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner((command, call) => {
      if (command.startsWith("tar ")) {
        const stageDir = call.argv[call.argv.indexOf("-C") + 1]!;
        writeFileSync(join(stageDir, "compose.yml"), "services: { app: { build: . } }\n");
      }
      if (command.includes(" up ")) return { stdout: "Building app...\nStarted\n" };
    });
    const host = new PluginHost([composePlugin({ data, runner })]);
    let downloadedUrl = "";
    let deployed = false;
    const chunks: string[] = [];
    const outcome = await deployComposeBundle(
      {
        data,
        runner,
        identity: { server: "https://kit.example.com", clientId: "cid", clientSecret: "csec" },
        access: accessFor("app-tick3d-1404333575-prod"),
        fetcher: (async (input: URL | string) => {
          downloadedUrl = String(input);
          return new Response(makeTarGz([{ name: "compose.yml", body: "services: {}\n" }]), { status: 200 });
        }) as unknown as typeof fetch,
        onDeployed: () => {
          deployed = true;
          host.refreshExposures();
        },
      },
      {
        kind: "compose-deploy",
        cardId: C("app-tick3d-1404333575-prod"),
        bundleId: "bundle-12345678",
        file: "compose.yml",
        hostnames: ["tick3d.example.com"],
        port: null,
        environment: "prod",
        recipeKey: "app",
        env: { AUTH_SECRET: "top-secret" },
        dump: null,
      },
      (chunk) => chunks.push(chunk),
    );
    expect(outcome.ok).toBe(true);
    expect(downloadedUrl).toBe("https://kit.example.com/connect/bundle/bundle-12345678");
    expect(deployed).toBe(true);
    expect(chunks.join("")).toContain("Building app...");
    const up = calls.find((c) => c.argv.includes("up"));
    const stage = up?.options?.cwd ?? "";
    expect(up?.argv).toEqual([
      "docker",
      "compose",
      "-p",
      "app-tick3d-1404333575-prod",
      "--project-directory",
      realpathSync(stage),
      "-f",
      "-",
      "up",
      "-d",
      "--build",
      "--remove-orphans",
    ]);
    const config = calls.find((c) => c.argv.includes("config"));
    expect(config?.argv.slice(-4)).toEqual([
      join(realpathSync(stage), "compose.yml"),
      "config",
      "--format",
      "json",
    ]);
    expect(config?.options?.env).toEqual(up?.options?.env);
    expect(up?.options?.env).toMatchObject({
      AUTH_SECRET: "top-secret",
      KITSHN_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      KITSHN_ACCESS_AUDIENCES: "aud-1,aud-2",
      KITSHN_RECIPE: "app",
      KITSHN_ENVIRONMENT: "prod",
      KITSHN_DEPLOYMENT: "app-tick3d-1404333575-prod",
    });
    expectInjected(up, KITSHN_NAMES, "top-secret");
    expect(host.exposures()).toEqual([
      expect.objectContaining({
        kind: "tunnel",
        cardId: "app-tick3d-1404333575-prod",
        hostname: "tick3d.example.com",
      }),
    ]);
  });

  it("backs up volumes and the data folder, with a dump, and pauses only a running app", async () => {
    const data = tempFolder();
    let running = "abc\n";
    const { runner } = composeRunner((command) => {
      if (command.startsWith("docker volume ls")) return { stdout: "shop_db\n" };
      if (command.includes(" ps ")) return { stdout: running };
    });
    const plugin = composePlugin({ data, runner });
    const host = new PluginHost([plugin]);
    await host.call("compose.deploy", at("shop", deployInput));
    mkdirSync(join(data, "apps", "shop", "data"), { recursive: true });
    const hook = await host.backupHook(C("shop"));
    expect(hook.paths).toEqual([
      { name: "volume-shop_db", volume: "shop_db" },
      { name: "data", folder: join(data, "apps", "shop", "data") },
    ]);
    expect(hook.dump).toEqual([
      "docker",
      "compose",
      "-p",
      "shop",
      "exec",
      "-T",
      "db",
      ...deployInput.dump.command,
    ]);
    expect(hook.quiesce).toEqual(["docker", "compose", "-p", "shop", "pause"]);
    expect(hook.resume).toEqual(["docker", "compose", "-p", "shop", "unpause"]);
    running = "";
    expect((await host.backupHook(C("shop"))).quiesce).toBeUndefined();
    expect(await plugin.backup!(C("other"))).toBeNull();
  });
});

describe("localhost plugin", () => {
  it("shares a port as a tunnel exposure, reports online and offline, and stops", async () => {
    const data = tempFolder();
    let listening = true;
    const plugin = localhostPlugin({ data, probe: async () => listening });
    const host = new PluginHost([plugin]);
    expect(
      await host.call("localhost.share", at("dev", { hostname: "dev.example.com", port: 5173 })),
    ).toEqual({ online: true });
    expect(host.exposures()).toEqual([
      { kind: "tunnel", cardId: "dev", hostname: "dev.example.com", service: { kind: "port", port: 5173 } },
    ]);
    listening = false;
    expect(await plugin.statuses()).toEqual([{ cardId: "dev", status: "offline" }]);
    await host.call("localhost.stop", at("dev", null));
    expect(host.exposures()).toEqual([]);
    await expect(host.call("localhost.stop", at("dev", null))).rejects.toThrow("not shared");
  });
});

describe("ports plugin (K-2005)", () => {
  const minecraft = {
    hostname: "mc.example.com",
    port: 25565,
    protocol: "tcp",
    srv: "minecraft",
    backup: {
      folder: "/srv/mc/world",
      dump: null,
      quiesce: ["rcon", "save-off"],
      resume: ["rcon", "save-on"],
      stop: null,
      start: null,
    },
  };

  function setup() {
    const data = tempFolder();
    const fake = fakeRunner();
    const grants = new GrantTable();
    grants.replace([{ cardId: C("mc"), public: false, rows: [] }], "h");
    const host = new PluginHost([
      portsPlugin({
        data,
        runner: fake.runner,
        grants,
        publicAddresses: async () => ({ v4: "203.0.113.7", v6: "2001:db8::7" }),
        log: () => {},
      }),
    ]);
    const lastScript = () => fake.calls.at(-1)?.options?.stdin ?? "";
    return { host, grants, lastScript, fake };
  }

  it("declares A, AAAA and SRV records and gates the port", async () => {
    const { host, lastScript } = setup();
    await host.call("ports.set", at("mc", minecraft));
    expect(host.exposures()).toEqual([
      {
        kind: "dns",
        cardId: "mc",
        records: [
          { type: "A", name: "mc.example.com", content: "203.0.113.7" },
          { type: "AAAA", name: "mc.example.com", content: "2001:db8::7" },
          { type: "SRV", name: "_minecraft._tcp.mc.example.com", target: "mc.example.com", port: 25565 },
        ],
      },
    ]);
    expect(lastScript()).toContain("tcp dport 25565 drop");
  });

  it("opens a door for a person's address, times it out in nftables, and needs none on a public card", async () => {
    const { host, grants, lastScript, fake } = setup();
    await host.call("ports.set", at("mc", minecraft));
    expect(await host.call("ports.open_door", at("mc", { ip: "198.51.100.4" }))).toEqual({
      open: true,
      door: true,
      seconds: DOOR_SECONDS,
    });
    expect(lastScript()).toContain(`elements = { 198.51.100.4 timeout ${DOOR_SECONDS}s }`);
    await expect(host.call("ports.open_door", at("mc", { ip: "nope" }))).rejects.toThrow("not an IP address");
    const token: Caller = { ...owner, verifier: "token" };
    await expect(host.call("ports.open_door", at("mc", { ip: "198.51.100.4" }, token))).rejects.toThrow(
      "only a person",
    );
    const runs = fake.calls.length;
    grants.replace([{ cardId: C("mc"), public: true, rows: [] }], "h2");
    expect(fake.calls.length).toBe(runs + 1);
    expect(lastScript()).not.toContain("dport 25565");
    expect(await host.call("ports.open_door", at("mc", { ip: "198.51.100.5" }))).toEqual({
      open: true,
      door: false,
    });
  });

  it("gives a backup hook for the world folder and removes the card with its doors", async () => {
    const { host, lastScript } = setup();
    await host.call("ports.set", at("mc", minecraft));
    expect(await host.backupHook(C("mc"))).toEqual({
      paths: [{ name: "world", folder: "/srv/mc/world" }],
      quiesce: ["rcon", "save-off"],
      resume: ["rcon", "save-on"],
    });
    await host.call("ports.remove", at("mc", null));
    expect(host.exposures()).toEqual([]);
    expect(lastScript()).not.toContain("25565");
    await expect(host.call("ports.remove", at("mc", null))).rejects.toThrow("not a port card");
  });
});

describe("exec plugin (Path B)", () => {
  it("streams the bytes of a run and fails on a non-zero exit", async () => {
    const { runner, calls } = fakeRunner((command) =>
      command === "false" ? { code: 3 } : { stdout: "hi\n" },
    );
    const host = new PluginHost([execPlugin({ runner, machineId: "mac" })]);
    const { chunks, sink } = collect();
    await host.stream("exec.run", at("mac", { argv: ["echo", "hi"], cwd: "/tmp", env: { A: "1" } }), sink);
    expect(chunks).toEqual(["hi\n"]);
    expect(calls[0]?.options).toEqual({ cwd: "/tmp", env: { A: "1" } });
    await expect(
      host.stream("exec.run", at("mac", { argv: ["false"], cwd: null, env: {} }), sink),
    ).rejects.toThrow("exited with 3");
    await expect(host.call("exec.run", at("mac", {}))).rejects.toThrow("is a stream op");
  });

  it("passes stdin to exec.run", async () => {
    const { runner, calls } = fakeRunner();
    const host = new PluginHost([execPlugin({ runner, machineId: "mac" })]);
    const { sink } = collect();
    await host.stream("exec.run", at("mac", { argv: ["cat"], cwd: null, env: {}, stdin: "hello" }), sink);
    expect(calls[0]?.options).toEqual({ env: {}, stdin: "hello" });
  });

  it("refuses a stdin above STDIN_MAX_BYTES of UTF-8 in both exec ops, and runs nothing", async () => {
    const { runner, calls } = fakeRunner(() => ({ code: 0, stdout: "" }));
    const host = new PluginHost([execPlugin({ runner, machineId: "mac" })]);
    const input = (stdin: string) => at("mac", { argv: ["cat"], cwd: null, env: {}, stdin });
    // "é" is 2 bytes: the limit counts bytes, not characters.
    for (const stdin of ["a".repeat(STDIN_MAX_BYTES + 1), "é".repeat(STDIN_MAX_BYTES / 2 + 1)]) {
      await expect(host.call("exec.call", input(stdin))).rejects.toThrow(`${STDIN_MAX_BYTES} bytes`);
      await expect(host.stream("exec.run", input(stdin), collect().sink)).rejects.toThrow(
        `${STDIN_MAX_BYTES} bytes`,
      );
    }
    expect(calls).toHaveLength(0);
    await host.call("exec.call", input("é".repeat(STDIN_MAX_BYTES / 2)));
    expect(calls).toHaveLength(1);
  });

  it("answers exec.call with the exit code, stdout and stderr, and keeps at most 256 KiB", async () => {
    const big = "x".repeat(CALL_OUTPUT_MAX_BYTES);
    const { runner, calls } = fakeRunner((command) =>
      command === "big" ? { stdout: big, stderr: "late" } : { stdout: "out", stderr: "err", code: 3 },
    );
    const host = new PluginHost([execPlugin({ runner, machineId: "mac" })]);
    const input = { argv: ["tool"], cwd: "/srv", env: { A: "1" }, stdin: "in" };
    expect(await host.call("exec.call", at("mac", input))).toEqual({
      exitCode: 3,
      stdout: "out",
      stderr: "err",
      truncated: false,
    });
    expect(calls[0]?.options).toEqual({ cwd: "/srv", env: { A: "1" }, stdin: "in" });
    expect(await host.call("exec.call", at("mac", { argv: ["big"], cwd: null, env: {} }))).toEqual({
      exitCode: 0,
      stdout: big,
      stderr: "",
      truncated: true,
    });
    await expect(host.call("exec.call", at("mac", { argv: [], cwd: null, env: {} }))).rejects.toThrow();
    await expect(host.stream("exec.call", at("mac", input), collect().sink)).rejects.toThrow("is a call op");
  });

  it("runs exec.call for real: stdin in, exit code and both outputs out, and stops at its timeout", async () => {
    const { bunRunner } = await import("./run.ts");
    const host = new PluginHost([execPlugin({ runner: bunRunner, machineId: "mac" })]);
    const script = "cat; printf ' err' >&2; exit 7";
    expect(
      await host.call(
        "exec.call",
        at("mac", { argv: ["sh", "-c", script], cwd: null, env: {}, stdin: "hi" }),
      ),
    ).toEqual({ exitCode: 7, stdout: "hi", stderr: " err", truncated: false });
    await expect(
      host.call("exec.call", at("mac", { argv: ["sleep", "5"], cwd: null, env: {}, timeoutMs: 50 })),
    ).rejects.toThrow("longer than 50 ms");
  });

  it("runs exec ops only on the place card of this machine", async () => {
    const { runner, calls } = fakeRunner();
    const host = new PluginHost([execPlugin({ runner, machineId: "mac" })]);
    const input = { argv: ["id"], cwd: null, env: {} };
    await expect(host.call("exec.call", at("app-on-mac", input))).rejects.toThrow(
      "only on the place card mac",
    );
    await expect(host.call("exec.call", at(null, input))).rejects.toThrow("only on the place card mac");
    await expect(host.stream("exec.run", at("app-on-mac", input), collect().sink)).rejects.toThrow(
      "only on the place card mac",
    );
    expect(calls).toEqual([]);
  });

  it("ends exec.call at its timeout even when a grandchild keeps the output open", async () => {
    const { bunRunner } = await import("./run.ts");
    const host = new PluginHost([execPlugin({ runner: bunRunner, machineId: "mac" })]);
    const started = Date.now();
    await expect(
      host.call(
        "exec.call",
        at("mac", { argv: ["sh", "-c", "sleep 5 & printf hi; wait"], cwd: null, env: {}, timeoutMs: 100 }),
      ),
    ).rejects.toThrow("longer than 100 ms");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("runs a real command with the Bun runner", async () => {
    const { bunRunner } = await import("./run.ts");
    const host = new PluginHost([execPlugin({ runner: bunRunner, machineId: "mac" })]);
    const { chunks, sink } = collect();
    await host.stream(
      "exec.run",
      at("mac", { argv: ["sh", "-c", "printf out; printf err >&2"], cwd: null, env: {} }),
      sink,
    );
    // stdout and stderr interleave in any order; both arrive, and nothing else.
    const output = chunks.join("");
    expect(output).toHaveLength(6);
    expect(output.replace("out", "").replace("err", "")).toBe("");
  });
});

function makeTarGz(entries: ReadonlyArray<{ name: string; type?: string; link?: string; body?: string }>) {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const data = new TextEncoder().encode(entry.body ?? "");
    header.set(new TextEncoder().encode(entry.name), 0);
    header.set(new TextEncoder().encode(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    if (entry.link) header.set(new TextEncoder().encode(entry.link), 157);
    header.set(new TextEncoder().encode("ustar\0"), 257);
    blocks.push(header);
    if (data.length > 0) {
      const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
      padded.set(data);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((sum, b) => sum + b.length, 0);
  const tar = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    tar.set(b, off);
    off += b.length;
  }
  return new Uint8Array(gzipSync(tar));
}

describe("validateTarGz", () => {
  it("accepts clean archives with internal symlinks and rejects traversal, escaping symlinks, and hardlinks", () => {
    expect(() =>
      validateTarGz(
        makeTarGz([
          { name: "compose.yml", body: "services: {}\n" },
          { name: "sub/link", type: "2", link: "../compose.yml" },
        ]),
      ),
    ).not.toThrow();
    expect(() => validateTarGz(makeTarGz([{ name: "../escape.txt", body: "x" }]))).toThrow("path traversal");
    expect(() => validateTarGz(makeTarGz([{ name: "/etc/passwd", body: "x" }]))).toThrow("unsafe path");
    expect(() => validateTarGz(makeTarGz([{ name: "bad", type: "2", link: "../../outside" }]))).toThrow(
      "escapes archive root",
    );
    expect(() =>
      validateTarGz(
        makeTarGz([
          { name: "dirlink", type: "2", link: "sub" },
          { name: "dirlink/file", body: "overwrite" },
        ]),
      ),
    ).toThrow("traverses symlink");
    expect(() => validateTarGz(makeTarGz([{ name: "hard", type: "1", link: "compose.yml" }]))).toThrow(
      "disallowed tar entry type",
    );
  });
});
