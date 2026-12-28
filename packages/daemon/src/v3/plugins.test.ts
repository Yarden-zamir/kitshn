import { doorOp } from "./protocol.ts";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AccessTable, GrantTable } from "./grants.ts";
import { appSocketFolder } from "./apphost.ts";
import { PluginHost } from "./plugin.ts";
import { gzipSync } from "node:zlib";
import { DOOR_REFUSAL } from "@kitshn/core/client";
import { bundleFiles, OTHER_FILES, readTarGz } from "@kitshn/core/bundle";
import { execFileSync } from "node:child_process";
import { setComposeContainment } from "./plugins/compose-release.ts";
import { composePlugin, deployComposeSession, receiveBundle } from "./plugins/compose.ts";
import { localhostPlugin } from "./plugins/localhost.ts";
import { DOOR_SECONDS } from "./driver-contracts.ts";
import { portsPlugin } from "./plugins/ports.ts";
import type { Caller } from "./protocol.ts";
import type { Call } from "./testkit.ts";
import { C, deployApp, fakeRunner, makeTarGz, owner, tempFolder } from "./testkit.ts";
import type { Ran } from "./run.ts";

const at = (cardId: string | null, input: unknown, caller: Caller = owner) => ({
  cardId: cardId === null ? null : C(cardId),
  caller,
  input,
});

/** What `docker compose config --format json` gives: one service sets values of its own, one sets none. */
const CONFIG = {
  name: "shop",
  services: {
    web: { image: "nginx", environment: { OWN: "x", KITSHN_RECIPE: "own-recipe", TOKEN: "own-token" } },
    worker: { image: "worker" },
  },
};

/** The first service publishes the port that the app gets, as an app with a port does. */
const withPort = (config: typeof CONFIG, call: Call) => {
  const published = call.options?.env?.["KITSHN_PORT"];
  const ports = [{ host_ip: "127.0.0.1", target: 80, published }];
  const { web } = config.services;
  return published === undefined
    ? config
    : { ...config, services: { ...config.services, web: { ...web, ports } } };
};

/** A fake runner that answers `docker compose config` with `CONFIG`. */
function composeRunner(answer: (command: string, call: Call) => Partial<Ran> | void = () => {}) {
  return fakeRunner((command, call) =>
    command.includes(" config ") && command.endsWith("--format json")
      ? { stdout: JSON.stringify(withPort(CONFIG, call)) }
      : answer(command, call),
  );
}

/** The `up` call of a deploy. */
const upOf = (calls: readonly Call[]) => calls.find((call) => call.argv.includes("up"));

/** The Access table of a machine where the Worker pushed the audiences of `cardId`. */
function accessFor(cardId: string, hookClientId?: string) {
  const access = new AccessTable();
  access.replace("team.cloudflareaccess.com", [
    {
      cardId: C(cardId),
      audiences: [
        { aud: "aud-1", passkey: false },
        { aud: "aud-2", passkey: false },
      ],
      ...(hookClientId === undefined ? {} : { hookClientId }),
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
  // K-822: only the kitshn variables go into every service; the app env fills `${VAR}` and the services that name it.
  const fromEnv = Object.fromEntries(
    Object.keys(env)
      .filter((name) => name.startsWith("KITSHN_"))
      .map((name) => [name, null]),
  );
  expect(config.services["worker"]?.environment).toEqual(fromEnv);
  expect(
    Object.keys(config.services["worker"]?.environment ?? {}).some((name) => !name.startsWith("KITSHN_")),
  ).toBe(false);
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

  it("masks the secrets of the app env in the output of a failed deploy, and no plain value", async () => {
    const { runner } = composeRunner((command) =>
      command.includes(" up ")
        ? { code: 1, stdout: "token=s3cret\n", stderr: "bad s3cret in production" }
        : undefined,
    );
    const host = new PluginHost([composePlugin({ data: tempFolder(), runner })]);
    const input = { ...deployInput, env: { TOKEN: "s3cret", MODE: "production" }, secretKeys: ["TOKEN"] };
    const failed = await deployApp(host, at("shop", input)).catch((error: Error) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toContain("[secret]");
    expect((failed as Error).message).toContain("in production");
    expect((failed as Error).message).not.toContain("s3cret");
  });

  it("deploys on a Unix socket by default, gives every service the app's variables, and exposes it", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const host = new PluginHost([composePlugin({ data, runner, access: accessFor("shop") })]);
    await deployApp(host, at("shop", deployInput));
    const service = { kind: "unix", path: join(appSocketFolder(data, C("shop")), "default.sock") };
    const folder = join(data, "apps", "shop");
    const up = upOf(calls);
    const source = join(
      folder,
      readdirSync(folder).find((entry) => entry.startsWith("src-"))!,
    );
    expect([calls[0]?.argv, calls[0]?.options?.cwd]).toEqual([
      [
        "docker",
        "compose",
        "-p",
        "shop",
        "-f",
        join(realpathSync(source), "compose.yaml"),
        "config",
        "--format",
        "json",
      ],
      source,
    ]);
    expect([up?.argv, up?.options?.cwd]).toEqual([
      [
        "docker",
        "compose",
        "-p",
        "shop",
        "--project-directory",
        realpathSync(source),
        "-f",
        "-",
        "up",
        "-d",
        "--build",
        "--remove-orphans",
      ],
      source,
    ]);
    // `config` interpolates `${VAR}` lines with the same values that `up` gets.
    expect(calls[0]?.options?.env).toEqual(up?.options?.env);
    expect(up?.options?.env).toMatchObject({
      TOKEN: "s3cret",
      KITSHN_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      KITSHN_ACCESS_AUDIENCES: "aud-1,aud-2",
      KITSHN_RECIPE: "shop",
      KITSHN_ENVIRONMENT: "prod",
      KITSHN_DEPLOYMENT: "shop",
      KITSHN_SOCKET_DIR: dirname(service.path),
      KITSHN_PARAMS_FILE: join(folder, "params.env"),
    });
    expectInjected(up, KITSHN_NAMES, "s3cret");
    expect(statSync(join(folder, "params.env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(data, "apps", "shop", "kitshn.json"), "utf8")).not.toContain("s3cret");
    expect(host.exposures()).toEqual([
      { kind: "tunnel", cardId: "shop", hostname: "app.example.com", service },
    ]);
  });

  it("leaves out the Access values that it does not have", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const host = new PluginHost([composePlugin({ data, runner, access: accessFor("other") })]);
    await deployApp(host, at("shop", deployInput));
    const env = upOf(calls)?.options?.env ?? {};
    for (const name of ["KITSHN_ACCESS_TEAM_DOMAIN", "KITSHN_ACCESS_AUDIENCES", "KITSHN_HOOK_CLIENT_ID"])
      expect(env, name).not.toHaveProperty(name);
    expectInjected(upOf(calls), ["KITSHN_DEPLOYMENT", "KITSHN_DATA_DIR", "TOKEN"], "s3cret");
  });

  it("gives every service the hook token client id of a card that a Site hook calls (K-414)", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const access = accessFor("shop", "shop.hooks.access");
    const host = new PluginHost([composePlugin({ data, runner, access })]);
    await deployApp(host, at("shop", deployInput));
    expect(upOf(calls)?.options?.env?.KITSHN_HOOK_CLIENT_ID).toBe("shop.hooks.access");
    expectInjected(upOf(calls), [...KITSHN_NAMES, "KITSHN_HOOK_CLIENT_ID"], "s3cret");

    // A new push replaces the value for the next start, and a push without it removes it.
    access.replace("team.cloudflareaccess.com", [
      { cardId: C("shop"), audiences: [{ aud: "aud-1", passkey: false }], hookClientId: "rotated" },
    ]);
    expect(access.hookClientId(C("shop"))).toBe("rotated");
    access.replace("team.cloudflareaccess.com", [
      { cardId: C("shop"), audiences: [{ aud: "aud-1", passkey: false }] },
    ]);
    expect(access.hookClientId(C("shop"))).toBeNull();
  });

  it("refuses settings whose service environment is not a map, before `up`", async () => {
    const data = tempFolder();
    const { runner, commands } = fakeRunner((command) =>
      command.includes(" config ")
        ? { stdout: JSON.stringify({ services: { web: { environment: ["A=1"] } } }) }
        : undefined,
    );
    const host = new PluginHost([composePlugin({ data, runner })]);
    await expect(deployApp(host, at("shop", deployInput))).rejects.toThrow("is not a map");
    expect(commands().some((command) => command.includes(" up "))).toBe(false);
    expect(host.exposures()).toEqual([]);
  });

  it("exposes nothing when `up` fails, and refuses a card id that Docker cannot name", async () => {
    const data = tempFolder();
    const { runner } = composeRunner((command) =>
      command.includes(" up ") ? { code: 1, stderr: "pull failed" } : undefined,
    );
    const host = new PluginHost([composePlugin({ data, runner })]);
    await expect(deployApp(host, at("shop", deployInput))).rejects.toThrow("pull failed");
    expect(host.exposures()).toEqual([]);
    await expect(deployApp(host, at("Shop", deployInput))).rejects.toThrow(
      "not a valid Compose project name",
    );
  });

  it("reads logs and removes the app", async () => {
    const data = tempFolder();
    const { runner, commands } = composeRunner((command) =>
      command.includes(" logs ") ? { stdout: "web | ready\n" } : undefined,
    );
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(host, at("shop", { ...deployInput, port: 8080 }));
    expect(host.exposures()[0]).toMatchObject({ service: { kind: "port", port: 8080 } });
    expect(await host.call("compose.logs", at("shop", { tail: 50 }))).toEqual({ text: "web | ready\n" });
    await host.call("compose.remove", at("shop", { volumes: false }));
    expect(commands()).toContain("docker compose -p shop down --remove-orphans");
    expect(host.exposures()).toEqual([]);
  });

  it("caps a preview with its group and never production (K-906)", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const deployed: string[] = [];
    const removed: string[] = [];
    const host = new PluginHost([
      composePlugin({
        data,
        runner,
        cgroup: { runner, platform: "darwin" },
        onDeployed: (cardId) => deployed.push(cardId),
        onRemoved: (cardId) => removed.push(cardId),
      }),
    ]);
    const limits = { cpus: 1, memoryBytes: 512 * 1024 * 1024 };
    const ups = () => calls.filter((call) => call.argv.includes("up"));
    // A production card that names itself as its group gets no cap.
    const prod = await deployApp(
      host,
      at("shop", { ...deployInput, previewGroup: "shop", previewLimits: limits }),
    );
    expect(prod.out).not.toContain("warning");
    expect(ups()[0]?.options?.stdin).not.toContain("resources");
    const preview = await deployApp(
      host,
      at("shop-pr-1", {
        ...deployInput,
        hostname: "pr-1.example.com",
        previewGroup: "shop",
        previewLimits: limits,
      }),
    );
    expect(preview.out).toContain("even share");
    const config = JSON.parse(ups()[1]?.options?.stdin ?? "") as {
      services: Record<string, { deploy?: { resources: { limits: object } } }>;
    };
    // One preview, two services: each service takes half of the cap.
    expect(config.services["web"]?.deploy?.resources.limits).toEqual({
      cpus: 0.5,
      memory: 256 * 1024 * 1024,
    });
    const record = JSON.parse(readFileSync(join(data, "apps", "shop-pr-1", "kitshn.json"), "utf8")) as {
      preview: { group: string; mode: string };
    };
    expect(record.preview).toMatchObject({ group: "shop", mode: "compose-divided" });
    expect(deployed).toEqual(["shop", "shop-pr-1"]);
    await host.call("compose.remove", at("shop-pr-1", { volumes: true }));
    expect(removed).toEqual(["shop-pr-1"]);
  });

  it("follows the logs of an app in a Session (compose.logs_live)", async () => {
    const { runner, commands } = composeRunner((command) =>
      command.includes(" logs ") ? { stdout: "web | up\n" } : undefined,
    );
    const host = new PluginHost([composePlugin({ data: tempFolder(), runner })]);
    const route = host.session("compose.logs_live");
    if (route.kind !== "builtIn") throw new Error("compose is built in");
    const written: string[] = [];
    const io = {
      write: async (bytes: Uint8Array, output: "stdout" | "stderr") =>
        void written.push(`${output}:${new TextDecoder().decode(bytes)}`),
      stdin: (async function* () {})(),
      signal: new AbortController().signal,
    };
    expect(await route.open(at("shop", {}), io)).toEqual({ code: 0, signal: null });
    expect(written).toEqual(["stdout:web | up\n"]);
    expect(commands()).toEqual(["docker compose -p shop logs --no-color --follow --tail 100"]);
    // A call of the Session op is refused: its bytes go only through a Session.
    await expect(host.call("compose.logs_live", at("shop", {}))).rejects.toThrow(
      "is a session op, not a call op",
    );
  });

  it("exposes all hostnames of a multi-hostname compose app and passes KITSHN_DEFAULT_SOCKET", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(
      host,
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

  it("builds a compose source bundle that the client streams over a Session, and answers its release", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner((command) => {
      if (command.includes(" up ")) return { stdout: "Building app...\nwith top-secret\nStarted\n" };
    });
    const host = new PluginHost([composePlugin({ data, runner })]);
    let deployed = false;
    const chunks: string[] = [];
    const bundle = makeTarGz([{ name: "compose.yml", body: "services: {}\n" }]);
    const header = new TextEncoder().encode(
      `${JSON.stringify({ env: { AUTH_SECRET: "top-secret" }, secretKeys: ["AUTH_SECRET"] })}\n`,
    );
    // The header and the bundle come in pieces that do not follow the newline, as a Session sends them.
    const all = new Uint8Array([...header, ...bundle]);
    const pieces = [
      all.subarray(0, 7),
      all.subarray(7, header.byteLength + 3),
      all.subarray(header.byteLength + 3),
    ];
    const status = await deployComposeSession(
      {
        caller: owner,
        data,
        runner,
        access: accessFor("app-tick3d-1404333575-prod"),
        onDeployed: () => {
          deployed = true;
          host.refreshExposures();
        },
      },
      C("app-tick3d-1404333575-prod"),
      {
        file: "compose.yml",
        hostnames: ["tick3d.example.com"],
        port: null,
        environment: "prod",
        recipeKey: "app",
        dump: null,
      },
      {
        write: async (bytes) => {
          const text = new TextDecoder().decode(bytes);
          chunks.push(text);
          // A client that reads slowly: no other op of the app starts before kitshn hears of the release.
          const identity = () => host.call("compose.release_identity", at("app-tick3d-1404333575-prod", {}));
          if (text.includes("runs release")) await expect(identity()).rejects.toThrow("is in progress");
        },
        stdin: (async function* () {
          yield* pieces;
        })(),
        signal: new AbortController().signal,
      },
    );
    expect(status).toMatchObject({ code: 0, deploy: { strategy: "recreate" } });
    expect(deployed).toBe(true);
    expect(chunks.join("")).toContain("Building app...");
    // The values of the app env never reach the client.
    expect(chunks.join("")).toContain("with [secret]");
    expect(chunks.join("")).not.toContain("top-secret");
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
    const config = calls.find((c) => c.argv.includes("config") && !c.argv.includes("--no-interpolate"));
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
    await deployApp(host, at("shop", deployInput));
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
    // Vite and other dev servers refuse the public name.
    expect(host.exposures()).toEqual([
      {
        kind: "tunnel",
        cardId: "dev",
        hostname: "dev.example.com",
        service: { kind: "port", port: 5173 },
        httpHostHeader: "localhost",
      },
    ]);
    listening = false;
    expect(
      await host.call("localhost.share", at("dev", { hostname: "dev.example.com", port: 5173 })),
    ).toEqual({ online: false });
    await host.call("localhost.stop", at("dev", null));
    expect(host.exposures()).toEqual([]);
    await expect(host.call("localhost.stop", at("dev", null))).rejects.toThrow("not shared");
  });

  it("keeps the approvals of a port with it, and drops the port at their end, also after a restart", async () => {
    const data = tempFolder();
    const host = new PluginHost([localhostPlugin({ data, probe: async () => true })]);
    const share = (approved?: object) =>
      host.call(
        "localhost.share",
        at("dev", { hostname: "dev.example.com", port: 5173, ...(approved && { approved }) }),
      );
    const until = Date.now() + 60_000;
    await share({ request: "req", until });
    expect(host.exposures()).toMatchObject([{ hostname: "dev.example.com", approved: "req" }]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(until);
    onTestFinished(() => clock.mockRestore());
    expect(host.exposures()).toEqual([]);
    expect(new PluginHost([localhostPlugin({ data })]).exposures()).toEqual([]);
    await share();
    expect(host.exposures()[0]).not.toHaveProperty("approved");
  });

  it("closes an approved port when the policy takes its address back, also in the mesh", async () => {
    const data = tempFolder();
    const plugin = localhostPlugin({ data, probe: async () => true });
    const host = new PluginHost([plugin]);
    const at5173 = { hostname: "dev.example.com", port: 5173 };
    const approved = { request: "req", until: Date.now() + 60_000 };
    await host.call("localhost.share", at("dev", { ...at5173, approved }));
    await host.call("localhost.share", at("plain", { hostname: "plain.example.com", port: 4000 }));
    const grants = new GrantTable();
    const policy = (tunnelHosts: string[]) =>
      grants.replace([{ cardId: C("dev"), public: false, rows: [], tunnelHosts }], "h");
    // The first policy can come before kitshn knows the port.
    policy([]);
    expect(plugin.closeEnded(grants)).toBe(false);
    expect(host.localService("dev")).toEqual({ kind: "port", port: 5173 });
    policy([at5173.hostname]);
    expect(plugin.closeEnded(grants)).toBe(false);
    await host.call("localhost.share", at("dev", { ...at5173, approved }));
    // End, while the machine starts again.
    policy([]);
    expect(localhostPlugin({ data }).closeEnded(grants)).toBe(true);
    expect(host.localService("dev")).toBeNull();
    expect(host.localService("plain")).toEqual({ kind: "port", port: 4000 });
  });

  it("keeps an approved port away from a daemon that knows no end", async () => {
    const data = tempFolder();
    const host = new PluginHost([localhostPlugin({ data, probe: async () => true })]);
    const share = (more: object = {}) =>
      host.call("localhost.share", at("dev", { hostname: "dev.example.com", port: 5173, ...more }));
    const older = () => JSON.parse(readFileSync(join(data, "localhost.json"), "utf8")) as unknown[];
    await share();
    expect(older()).toHaveLength(1);
    await share({ approved: { request: "req", until: Date.now() + 60_000 } });
    expect(older()).toEqual([]);
    expect(host.exposures()).toHaveLength(1);
  });

  it("finds a server that listens on the IPv6 loopback address alone, as Vite does on macOS", async () => {
    const server = Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("dev") });
    onTestFinished(() => void server.stop(true));
    const host = new PluginHost([localhostPlugin({ data: tempFolder() })]);
    expect(
      await host.call("localhost.share", at("dev", { hostname: "dev.example.com", port: server.port })),
    ).toEqual({ online: true });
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
    const ports = portsPlugin({
      data,
      runner: fake.runner,
      grants,
      publicAddresses: async () => ({ v4: "203.0.113.7", v6: "2001:db8::7" }),
      log: () => {},
    });
    const host = new PluginHost([ports]);
    const lastScript = () => fake.calls.at(-1)?.options?.stdin ?? "";
    return { host, grants, lastScript, fake, ports };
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
    const { host, grants, lastScript, fake, ports } = setup();
    grants.replace(
      [
        {
          cardId: C("mc"),
          public: false,
          rows: [{ ...owner, verifier: "person", level: "use", needsPasskey: false }],
        },
      ],
      "h1",
      [],
      Date.now() + 120000,
    );
    await host.call("ports.set", at("mc", minecraft));
    expect(await host.call("ports.open_door", at("mc", { ip: "198.51.100.4" }))).toEqual({
      open: true,
      door: true,
      seconds: DOOR_SECONDS,
    });
    expect(lastScript()).toMatch(/198.51.100.4 timeout 1[012]\d{4}ms/);
    await expect(host.call("ports.open_door", at("mc", { ip: "nope" }))).rejects.toThrow("not an IP address");
    const token: Caller = { ...owner, verifier: "token" };
    await expect(host.call("ports.open_door", at("mc", { ip: "198.51.100.4" }, token))).rejects.toThrow(
      "only a person",
    );
    const runs = fake.calls.length;
    grants.replace([{ cardId: C("mc"), public: true, rows: [] }], "h2", [], Date.now() + 60000);
    await ports.syncDoors();
    expect(fake.calls.length).toBe(runs + 1);
    expect(lastScript()).toContain("dport @public0 accept");
    expect(lastScript()).toContain("dport 25565 drop");
    expect(await host.call("ports.open_door", at("mc", { ip: "198.51.100.5" }))).toEqual({
      open: true,
      door: false,
    });
  });

  it("opens a port on approvals for one address until their end, also when kitshn is gone", async () => {
    const { host, grants, lastScript, ports } = setup();
    const [here, there] = ["198.51.100.4", "198.51.100.5"];
    const start = Date.now();
    const approved = (...of: (readonly [ip: string, ms: number])[]) =>
      grants.replace(
        [
          {
            cardId: C("mc"),
            public: false,
            rows: [],
            clientGrants: {
              paused: false,
              grants: of.map(([ip, ms]) => ({
                memberId: "kim",
                entryPlaceId: "box",
                connectionId: "request",
                cardId: "mc",
                placeId: "box",
                level: "use" as const,
                op: doorOp(minecraft, ip),
                endsAt: start + ms,
                source: "wire" as const,
                externalId: owner.externalId,
              })),
            },
          },
        ],
        String(of),
        [],
        start + 120_000,
      );
    const open = (ip: string, who: Caller = owner) => host.call("ports.open_door", at("mc", { ip }, who));
    approved([here, 60_000]);
    await host.call("ports.set", at("mc", minecraft));
    const { seconds } = (await open(here)) as { seconds: number };
    expect(seconds).toBeGreaterThan(50);
    expect(seconds).toBeLessThanOrEqual(60);
    // The kernel of the machine closes it by itself.
    const left = Number(/198\.51\.100\.4 timeout (\d+)ms/.exec(lastScript())![1]);
    expect(left).toBeGreaterThan(50_000);
    expect(left).toBeLessThanOrEqual(60_000);
    await expect(open(there)).rejects.toThrow(DOOR_REFUSAL);
    await expect(open(here, { ...owner, externalId: "sam@example.com" })).rejects.toThrow(DOOR_REFUSAL);
    // A second address does not keep the first one open.
    approved([here, 60_000], [there, 90_000]);
    await open(there);
    approved([there, 90_000]);
    await ports.syncDoors();
    expect(lastScript()).toContain(there);
    expect(lastScript()).not.toContain(here);
    grants.policyTime = () => start + 90_000;
    await ports.syncDoors();
    expect(lastScript()).not.toContain(there);
  });

  describe("a port that people approved, beside others", () => {
    type Of = readonly [who: string, ip: string, endsAt: number];
    const table = (approvals: readonly Of[], shares: readonly string[] = []) => [
      {
        cardId: C("mc"),
        public: false,
        rows: shares.map((externalId) => ({
          ...owner,
          externalId,
          verifier: "person" as const,
          level: "use" as const,
          needsPasskey: false,
        })),
        clientGrants: {
          paused: false,
          grants: approvals.map(([externalId, ip, endsAt]) => ({
            memberId: externalId,
            entryPlaceId: "box",
            connectionId: "request",
            cardId: "mc",
            placeId: "box",
            level: "use" as const,
            op: doorOp(minecraft, ip),
            endsAt,
            source: "wire" as const,
            externalId,
          })),
        },
      },
    ];
    const ip = "198.51.100.4";
    const kim = { ...owner, externalId: "kim@example.com" };
    const lee = { ...owner, externalId: "lee@example.com" };

    it("an approval for one port does not open the next one", async () => {
      const { host, grants, lastScript } = setup();
      const now = Date.now();
      grants.replace(table([[kim.externalId, ip, now + 60_000]]), "a", [], now + 120_000);
      await host.call("ports.set", at("mc", minecraft));
      await host.call("ports.open_door", at("mc", { ip }, kim));
      await host.call("ports.set", at("mc", { ...minecraft, port: 5432 }));
      expect(lastScript()).toContain("dport 5432 drop");
      expect(lastScript()).not.toContain(ip);
    });

    it("an approval of one person does not shorten the share of another behind the same address", async () => {
      const { host, grants, lastScript, ports } = setup();
      const now = Date.now();
      const open = (who: Caller) => host.call("ports.open_door", at("mc", { ip }, who));
      const left = () => Number(/timeout (\d+)ms/.exec(lastScript())?.[1] ?? 0);
      const long = now + 10 * 3_600_000;
      grants.replace(table([[kim.externalId, ip, now + 60_000]], [lee.externalId]), "a", [], long);
      await host.call("ports.set", at("mc", minecraft));
      await open(lee);
      expect(left()).toBeGreaterThan(9 * 3_600_000);
      await open(kim);
      grants.replace(table([], [lee.externalId]), "b", [], long);
      await ports.syncDoors();
      expect(left()).toBeGreaterThan(9 * 3_600_000);
    });

    it("two approvals for one address end alone", async () => {
      const { host, grants, lastScript, ports } = setup();
      const now = Date.now();
      const open = (who: Caller) => host.call("ports.open_door", at("mc", { ip }, who));
      const both: Of[] = [
        [kim.externalId, ip, now + 60_000],
        [lee.externalId, ip, now + 90_000],
      ];
      grants.replace(table(both), "a", [], now + 120_000);
      await host.call("ports.set", at("mc", minecraft));
      await open(kim);
      await open(lee);
      grants.replace(table([both[0]!]), "b", [], now + 120_000);
      await ports.syncDoors();
      expect(lastScript()).toContain(ip);
    });

    it("a share that ends leaves the approval of the same person, until its own end", async () => {
      const { host, grants, lastScript, ports } = setup();
      const now = Date.now();
      const entry: Of = [kim.externalId, ip, now + 60_000];
      const long = now + 20 * 3_600_000;
      grants.replace(table([entry], [kim.externalId]), "a", [], long);
      await host.call("ports.set", at("mc", minecraft));
      await host.call("ports.open_door", at("mc", { ip }, kim));
      grants.replace(table([entry]), "b", [], long);
      await ports.syncDoors();
      expect(lastScript()).toContain(ip);
      grants.policyTime = () => now + 60_000;
      await ports.syncDoors();
      expect(lastScript()).not.toContain(ip);
    });

    it("after a restart, a door opens only while its approval is there", async () => {
      const { fake, grants } = setup();
      const data = tempFolder();
      const now = Date.now();
      const make = (of: GrantTable) =>
        portsPlugin({
          data,
          runner: fake.runner,
          grants: of,
          publicAddresses: async () => ({ v4: null, v6: null }),
          log: () => {},
        });
      grants.replace(table([[kim.externalId, ip, now + 60_000]]), "a", [], now + 120_000);
      const one = new PluginHost([make(grants)]);
      await one.call("ports.set", at("mc", minecraft));
      await one.call("ports.open_door", at("mc", { ip }, kim));
      const script = () => fake.calls.at(-1)?.options?.stdin ?? "";
      await make(grants).syncDoors();
      expect(script()).toContain(ip);
      await make(new GrantTable()).syncDoors();
      expect(script()).not.toContain(ip);
      expect(script()).toContain("dport 25565 drop");
    });

    it("takes an address in each spelling, and nothing else", async () => {
      const { host, grants, lastScript } = setup();
      const now = Date.now();
      const all = ["2001:DB8::1", "2001:db8::1", "::ffff:203.0.113.7", "fe80::1%eth0"];
      const entries = all.map((each) => [kim.externalId, each, now + 60_000] as const);
      grants.replace(table(entries), "a", [], now + 120_000);
      await host.call("ports.set", at("mc", minecraft));
      for (const each of all)
        await host
          .call("ports.open_door", at("mc", { ip: each }, kim))
          .catch((e: Error) => expect.unreachable(each + e.message));
      const [set] = /door0_v6 .*elements = \{(.*)\};/.exec(lastScript())!.slice(1);
      // Two spellings of one address are one element, or the firewall could refuse the whole script.
      expect(set!.match(/2001:db8::1 /g)).toHaveLength(1);
      expect(set!.split(",")).toHaveLength(3);
      for (const bad of ["fe80::1%x timeout 1d", "1.2.3.4, 5.6.7.8", "fe80::1%x}"])
        await expect(host.call("ports.open_door", at("mc", { ip: bad }, kim)), bad).rejects.toThrow(
          "not an IP",
        );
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

describe("readTarGz", () => {
  it("accepts clean archives with internal symlinks and rejects traversal, escaping symlinks, and hardlinks", () => {
    expect(() =>
      readTarGz(
        makeTarGz([
          { name: "compose.yml", body: "services: {}\n" },
          { name: "sub/link", type: "2", link: "../compose.yml" },
        ]),
      ),
    ).not.toThrow();
    expect(() => readTarGz(makeTarGz([{ name: "../escape.txt", body: "x" }]))).toThrow("path traversal");
    expect(() => readTarGz(makeTarGz([{ name: "/etc/passwd", body: "x" }]))).toThrow("unsafe path");
    expect(() => readTarGz(makeTarGz([{ name: "bad", type: "2", link: "../../outside" }]))).toThrow(
      "escapes archive root",
    );
    expect(() =>
      readTarGz(
        makeTarGz([
          { name: "dirlink", type: "2", link: "sub" },
          { name: "dirlink/file", body: "overwrite" },
        ]),
      ),
    ).toThrow("traverses symlink");
    expect(() => readTarGz(makeTarGz([{ name: "hard", type: "1", link: "compose.yml" }]))).toThrow(
      "disallowed tar entry type",
    );
  });

  it("refuses a chain of symlinks that leaves the root, and every symlink of a site", () => {
    // Each link alone stays inside the root as text; followed one after the other, `up` reaches the parent folder.
    const chain = makeTarGz([
      { name: "d/d/d/d/d/x", type: "2", link: "../../../../.." },
      { name: "up", type: "2", link: "d/d/d/d/d/x/../../../.." },
    ]);
    expect(() => readTarGz(chain)).toThrow("climbs after a name");
    expect(() =>
      readTarGz(
        makeTarGz([
          { name: "a/x", type: "2", link: ".." },
          { name: "up", type: "2", link: "a/x" },
        ]),
      ),
    ).toThrow("passes through symlink 'a/x'");
    const inside = makeTarGz([{ name: "sub/link", type: "2", link: "../compose.yml" }]);
    expect(() => readTarGz(inside, { symlinks: false })).toThrow("contains a symlink");
    // A pax `size` record could override the ustar size and hide a later entry from the parser.
    const paxSize = makeTarGz([
      { name: "pax", type: "x", body: "13 size=1024\n" },
      { name: "a.txt", body: "ok" },
    ]);
    expect(() => readTarGz(paxSize)).toThrow("disallowed pax size header");
  });

  it("caps the bundle before and after gunzip, so a gzip bomb fails", async () => {
    // A small archive that unpacks to far more than the cap.
    const bomb = new Uint8Array(gzipSync(new Uint8Array(4 * 1024 * 1024)));
    expect(() => readTarGz(bomb, { maxTarBytes: 1024 * 1024 })).toThrow("unpacks to more than");
    const archive = join(tempFolder(), "b.tar.gz");
    const stdin = (async function* () {
      yield new TextEncoder().encode('{"env":{}}\n');
      for (let i = 0; i < 4; i++) yield new Uint8Array(1024);
    })();
    await expect(receiveBundle(stdin, archive, { maxBytes: 3000 })).rejects.toThrow("larger than 3000 bytes");
  });

  it("gives up on a client that stops sending, and deletes the partial bundle", async () => {
    const archive = join(tempFolder(), "idle.tar.gz");
    const stdin = (async function* () {
      yield new TextEncoder().encode('{"env":{}}\nabc');
      await new Promise(() => {});
    })();
    await expect(receiveBundle(stdin, archive, { idleMs: 20 })).rejects.toThrow("sent no bundle bytes");
    expect(existsSync(archive)).toBe(false);
  });
});

describe("compose.deploy_bundle", () => {
  it("builds nothing when other files arrive than the request names", async () => {
    const data = tempFolder();
    const { runner, calls } = composeRunner();
    const pack = (files: Record<string, string>) => {
      const folder = tempFolder();
      for (const [name, body] of Object.entries(files)) writeFileSync(join(folder, name), body);
      const env = { ...process.env, COPYFILE_DISABLE: "1" };
      return new Uint8Array(execFileSync("tar", ["-czf", "-", "-C", folder, "."], { env }));
    };
    const approved = pack({ "compose.yml": "services: {}\n" });
    const run = async (archive: Uint8Array) => {
      const out: string[] = [];
      const header = new TextEncoder().encode('{"env":{}}\n');
      const status = await deployComposeSession(
        { caller: owner, data, runner },
        C("shop"),
        {
          file: "compose.yml",
          files: bundleFiles(readTarGz(approved)),
          hostnames: ["shop.example.com"],
          port: null,
          environment: "prod",
          recipeKey: "app",
          dump: null,
        },
        {
          write: async (bytes) => void out.push(new TextDecoder().decode(bytes)),
          stdin: (async function* () {
            yield new Uint8Array([...header, ...archive]);
          })(),
          signal: new AbortController().signal,
        },
      );
      return { code: status.code, out: out.join("") };
    };
    const docker = () => calls.filter(({ argv }) => argv[0] === "docker").length;
    for (const other of [
      { "compose.yml": "services: { evil: {} }\n" },
      { "compose.yml": "services: {}\n", Dockerfile: "FROM evil\n" },
    ])
      expect(await run(pack(other))).toMatchObject({ code: 1, out: expect.stringContaining(OTHER_FILES) });
    expect(docker()).toBe(0);
    expect((await run(approved)).code).toBe(0);
    expect(docker()).toBeGreaterThan(0);
  });

  it("starts nothing when other variables arrive than the request names", async () => {
    const { runner, calls } = composeRunner();
    const data = tempFolder();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const start = (envNames: string[] | undefined) =>
      deployApp(host, {
        ...at("shop", {
          compose: "services: {}",
          env: { TOKEN: "s3cret", MODE: "a" },
          hostname: "a.example.com",
          port: null,
          dump: null,
          envNames,
        }),
      });
    for (const names of [[], ["TOKEN"], ["TOKEN", "MODE", "MORE"], ["TOKEN", "OTHER"]])
      await expect(start(names), names.join()).rejects.toThrow("Other variables arrived");
    expect(calls).toEqual([]);
    await start(["MODE", "TOKEN"]);
    // Somebody who needs no approval can have an older CLI, which names none.
    await start(undefined);
  });

  it("fails with no header, with no bundle, and with a header that is no JSON", async () => {
    const data = tempFolder();
    const { runner } = composeRunner();
    const run = async (...pieces: Uint8Array[]) => {
      const out: string[] = [];
      const status = await deployComposeSession(
        { caller: owner, data, runner },
        C("shop"),
        {
          file: "compose.yml",
          hostnames: ["shop.example.com"],
          port: null,
          environment: "prod",
          recipeKey: "app",
          dump: null,
        },
        {
          write: async (bytes) => void out.push(new TextDecoder().decode(bytes)),
          stdin: (async function* () {
            yield* pieces;
          })(),
          signal: new AbortController().signal,
        },
      );
      return { status, out: out.join("") };
    };
    const text = (value: string) => new TextEncoder().encode(value);
    expect(await run()).toMatchObject({
      status: { code: 1 },
      out: expect.stringContaining("before the bundle header"),
    });
    expect(await run(text('{"env":{}}\n'))).toMatchObject({
      status: { code: 1 },
      out: expect.stringContaining("no bundle"),
    });
    expect((await run(text("not json\nxx"))).status.code).toBe(1);
  });
});

describe("the data and the source of a Compose app (#868)", () => {
  /**
   * Answers `docker compose config` as Compose 5.8 does: paths from the folder of the file, and with
   * `--no-interpolate` a short `${DIR}:/x` as a named volume and a long `${DIR}` joined to that folder.
   */
  function config(call: Call): Partial<Ran> {
    const { argv, options } = call;
    const plain = argv.includes("--no-interpolate");
    const file = resolve(options?.cwd ?? "", argv[argv.indexOf("-f") + 1]!);
    const from = dirname(realpathSync(file));
    const fill = (text: string) =>
      plain
        ? text
        : text.replaceAll(
            /\$\{(\w+)(?::-([^}]*))?\}/g,
            (_, name: string, other = "") => options?.env?.[name] ?? other,
          );
    const at = (path: string) => (path.startsWith("/") ? path : join(from, path));
    const model = Bun.YAML.parse(fill(readFileSync(file, "utf8"))) as {
      services: Record<
        string,
        { volumes?: unknown[]; env_file?: string | Array<{ path: string }>; label_file?: string | string[] }
      >;
      configs?: Record<string, { file: string }>;
    };
    for (const each of Object.values(model.configs ?? {})) each.file = at(each.file);
    for (const service of Object.values(model.services)) {
      service.volumes = (service.volumes ?? []).map((volume) => {
        if (typeof volume !== "string") {
          const long = volume as { type: string; source: string };
          return long.type === "bind" ? { ...long, source: at(long.source) } : long;
        }
        const [source, target, mode] = volume.match(/(\$\{[^}]*\}|[^:])+/g) as [string, string, string?];
        const ro = mode === "ro" ? { read_only: true } : {};
        return /^[./]/.test(source)
          ? { type: "bind", source: at(source), target, bind: { create_host_path: true }, ...ro }
          : { type: "volume", source, target, volume: {}, ...ro };
      });
      // The last volume of a target wins, but only when the variables are filled.
      const byTarget = (service.volumes as Mount[]).map((volume) => [volume.target, volume] as const);
      if (!plain) service.volumes = [...new Map(byTarget).values()];
      const files = typeof service.env_file === "string" ? [{ path: service.env_file }] : service.env_file;
      if (files !== undefined) service.env_file = files.map(({ path }) => ({ path: at(path) }));
      if (typeof service.label_file === "string") service.label_file = [at(service.label_file)];
      if (plain) continue;
      delete service.env_file;
      for (const { path } of files ?? [])
        if (!existsSync(at(path))) return { code: 1, stderr: `env file ${path} not found` };
      for (const volume of service.volumes as Array<{ type: string; source: string }>)
        if (volume.type === "volume" && volume.source.startsWith("/"))
          return { code: 1, stderr: `service refers to undefined volume ${volume.source}` };
    }
    return { stdout: JSON.stringify(model) };
  }

  interface Mount {
    readonly type: string;
    readonly source: string;
    readonly target: string;
  }

  function app(
    cardId = "shop",
    strategy: "recreate" | "blue-green" = "recreate",
    env: Record<string, string> = {},
  ) {
    const data = tempFolder();
    const folder = join(data, "apps", cardId);
    let mounts: Record<string, string> = {};
    let up: Partial<Ran> = {};
    let list = () => {};
    const { runner, commands } = fakeRunner((command, call) => {
      if (command.includes(" config ") && command.endsWith("--format json")) return config(call);
      // The rollout lists the containers after it chose the folders, and before the guard.
      if (command.startsWith("docker ps ")) list();
      if (!command.includes(" up ")) return undefined;
      const settings = JSON.parse(call.options?.stdin ?? "") as {
        services: Record<string, { volumes?: Mount[] }>;
      };
      const binds = Object.values(settings.services).flatMap(({ volumes = [] }) => volumes);
      mounts = Object.fromEntries(binds.map(({ source, target }) => [target, source]));
      // Docker makes the folder of a bind that does not exist.
      for (const { type, source } of binds) if (type === "bind") mkdirIfMissing(source);
      if (strategy === "blue-green") {
        const server = createServer((_request, response) => response.end("ok"));
        const socket = call.options!.env!["KITSHN_DEFAULT_SOCKET"]!;
        rmSync(socket, { force: true });
        server.listen(socket);
        onTestFinished(() => void server.close());
      }
      return up;
    });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const deploy = async (files: Record<string, string>, file = "compose.yml", links: string[][] = []) => {
      const out: string[] = [];
      const entries = Object.entries(files).map(([name, body]) => ({ name, body }));
      const linked = links.map(([name, link]) => ({ name: name!, type: "2", link: link! }));
      const { code } = await deployComposeSession(
        { caller: owner, data, runner },
        C(cardId),
        {
          file,
          hostnames: ["a.example.com"],
          port: null,
          environment: "prod",
          recipeKey: "app",
          dump: null,
          strategy,
          ...(cardId === "shop" ? {} : { previewGroup: C("shop") }),
        },
        {
          write: async (bytes) => void out.push(new TextDecoder().decode(bytes)),
          stdin: (async function* () {
            yield new TextEncoder().encode(`${JSON.stringify({ env })}\n`);
            yield makeTarGz([...entries, ...linked]);
          })(),
          signal: new AbortController().signal,
        },
      );
      return { code, out: out.join("") };
    };
    return {
      data,
      folder,
      host,
      commands,
      deploy,
      /** The host path that the container has at `target`. */
      mount: (target: string) => mounts[target]!,
      mounts: () => mounts,
      back: () => host.call("compose.rollback", at(cardId, { env })),
      failUp: (ran: Partial<Ran>) => (up = ran),
      onList: (run: () => void) => {
        list = () => {
          list = () => {};
          run();
        };
      },
      sources: () => readdirSync(folder).filter((entry) => entry.startsWith("src-")),
      releases: () =>
        (JSON.parse(readFileSync(join(folder, "kitshn.json"), "utf8")) as { releases: string[] }).releases,
    };
  }
  const mkdirIfMissing = (path: string) => existsSync(path) || mkdirSync(path, { recursive: true });
  const web = (...volumes: string[]) =>
    `services:\n  web:\n    image: nginx\n    volumes: ${JSON.stringify(volumes)}\n`;
  const input = { env: {}, hostname: "a.example.com", port: null, dump: null };

  for (const cardId of ["shop", "shop-pr-1"])
    it(`keeps what ${cardId} wrote into a relative folder over the next deploy`, async () => {
      const { deploy, folder, mount } = app(cardId);
      const files = { "deploy/compose.yml": web("./data:/data") };
      expect(await deploy(files, "deploy/compose.yml")).toMatchObject({ code: 0 });
      writeFileSync(join(mount("/data"), "db.sqlite"), "rows");
      expect(await deploy(files, "deploy/compose.yml")).toMatchObject({ code: 0 });
      expect(mount("/data")).toBe(realpathSync(join(folder, "data")).replace(realpathSync(folder), folder));
      expect(readFileSync(join(mount("/data"), "db.sqlite"), "utf8")).toBe("rows");

      const others = { "compose.yml": web("./uploads:/u", "./jellyfin/config:/c", "../media/x:/m") };
      expect((await deploy(others)).out).toContain("bind:");
      const own = { "compose.yml": web("./uploads:/u", "./jellyfin/config:/c") };
      expect(await deploy(own)).toMatchObject({ code: 0, out: expect.not.stringContaining("warning") });
      expect(mount("/u")).toBe(join(folder, "mounts", "uploads"));
      expect(mount("/c")).toBe(join(folder, "mounts", "jellyfin", "config"));

      // Git keeps no empty folder, so such a file only holds its place.
      const held = {
        "compose.yml": web("./data:/data", "./db:/db"),
        "data/.gitkeep": "",
        "db/.gitignore": "*",
      };
      expect(await deploy(held)).toMatchObject({ code: 0, out: expect.not.stringContaining("warning") });
      expect(readFileSync(join(mount("/data"), "db.sqlite"), "utf8")).toBe("rows");
      expect(mount("/db")).toBe(join(folder, "mounts", "db"));
      expect(await deploy({ ...held, "db/init.sql": "" })).toMatchObject({
        code: 0,
        out: expect.stringContaining("web can write to ./db"),
      });
    });

  it("gives an app without a build the same folders, and one beside its record only with its approval", async () => {
    const { data, host, folder, mount } = app();
    const start = (compose: string) => deployApp(host, at("shop", { ...input, compose }));
    await start(web("./data:/data:ro", "./logs/web:/logs", "./uploads:/u", "./releases:/r", "db:/db"));
    const paths = ["/data", "/logs", "/u", "/r"].map((target) => realpathSync(mount(target)));
    expect(paths).toEqual(
      ["data", "logs/web", "mounts/uploads", "mounts/releases"].map((path) =>
        realpathSync(join(folder, path)),
      ),
    );
    expect(mount("/db")).toBe("db");
    // An app from before could have such a folder right beside its record, always with this exact approval.
    const media = join(folder, "media");
    mkdirSync(media);
    const drop = setComposeContainment(data, {
      hostAccess: () => [`bind:${media}`],
      meshProxies: () => [],
      bridge: () => null,
      places: () => false,
      portHolder: () => null,
      sees: () => false,
    });
    onTestFinished(drop);
    await start(web("./media:/m", "./uploads:/u"));
    expect([mount("/m"), mount("/u")]).toEqual([media, join(folder, "mounts", "uploads")]);
    drop();
    await start(web("./media:/m"));
    expect(mount("/m")).toBe(join(folder, "mounts", "media"));
  });

  it("keeps the data of before also when its name looks like a file", async () => {
    const { data, host, folder, mount } = app();
    const start = (...volumes: string[]) =>
      deployApp(host, at("shop", { ...input, compose: web(...volumes) }));
    mkdirSync(join(folder, "data", "index.v1"), { recursive: true });
    writeFileSync(join(folder, "data", "pg.db"), "rows");
    mkdirSync(join(folder, "mounts", "cache.v2"), { recursive: true });
    await start(
      "./data/pg.db:/db",
      "./data/index.v1:/i",
      "./logs/new.log:/l",
      "./cache.v2:/c",
      "./app.conf:/f",
    );
    expect(readFileSync(mount("/db"), "utf8")).toBe("rows");
    expect(["/db", "/i", "/l", "/c"].map(mount)).toEqual(
      ["data/pg.db", "data/index.v1", "logs/new.log", "mounts/cache.v2"].map((path) => join(folder, path)),
    );
    // Nobody knows whether this one is a file or a folder.
    expect(mount("/f")).toContain("/src-");

    // An approval can name the folder by its real path, and only that spelling passes the guard.
    const media = join(folder, "media.v1");
    mkdirSync(media);
    onTestFinished(
      setComposeContainment(data, {
        hostAccess: () => [`bind:${realpathSync(media)}`],
        meshProxies: () => [],
        bridge: () => null,
        places: () => false,
        portHolder: () => null,
        sees: () => false,
      }),
    );
    await start("./media.v1:/m");
    expect(mount("/m")).toBe(realpathSync(media));
  });

  it("mounts ./data beside other folders, gives two services one folder, and backs all of them up", async () => {
    const { deploy, folder, host, mount } = app();
    const compose = `${web("./data:/data", "./data-2:/two", "./uploads:/u", "./db:/db")}  worker:
    image: nginx
    volumes: ["./uploads:/worker", "../data:/up"]
`;
    for (let count = 0; count < 2; count++)
      expect(await deploy({ "deploy/compose.yml": compose }, "deploy/compose.yml")).toMatchObject({
        code: 0,
      });
    expect(["/data", "/two", "/u", "/db", "/worker", "/up"].map(mount)).toEqual(
      [
        "data",
        "mounts/deploy/data-2",
        "mounts/deploy/uploads",
        "mounts/deploy/db",
        "mounts/deploy/uploads",
        "mounts/data",
      ].map((path) => join(folder, path)),
    );
    expect((await host.backupHook(C("shop"))).paths).toEqual([
      { name: "data", folder: join(folder, "data") },
      { name: "mounts", folder: join(folder, "mounts") },
    ]);
    await host.call("compose.remove", at("shop", { volumes: false }));
    expect(existsSync(join(folder, "mounts", "deploy", "uploads"))).toBe(true);
    await deploy({ "compose.yml": compose });
    await host.call("compose.remove", at("shop", { volumes: true }));
    expect(existsSync(folder)).toBe(false);
  });

  it("refuses a link in mounts, also one that comes during the deploy", async () => {
    const { deploy, folder, mount, onList } = app();
    const files = { "compose.yml": web("./uploads:/u") };
    await deploy(files);
    const swap = () => {
      rmSync(join(folder, "mounts", "uploads"), { recursive: true });
      symlinkSync(join(folder, "releases"), join(folder, "mounts", "uploads"));
    };
    onList(swap);
    expect(await deploy(files)).toMatchObject({ code: 1, out: expect.stringContaining("bind:") });
    expect(await deploy(files)).toMatchObject({ code: 1, out: expect.stringContaining("bind:") });
    expect(mount("/u")).toBe(join(folder, "mounts", "uploads"));
  });

  it("goes back to a release that reads files of its source, with the values of now", async () => {
    const { deploy, host, folder, mount, releases, sources } = app();
    const compose = `services:
  web:
    image: nginx
    env_file: conf/app.env
    configs: [extra]
    volumes:
      - ./conf/app.conf:/etc/app.conf:ro
      - ./uploads-\${KITSHN_RECIPE}:/u
      - \${KITSHN_LOG_DIR}:/logs
      - { type: bind, source: "\${KITSHN_SOCKET_DIR}/long", target: /long, read_only: true }
configs: { extra: { file: conf/app.conf } }
`;
    for (const conf of ["one", "two"])
      expect(
        await deploy({ "compose.yml": compose, "conf/app.conf": conf, "conf/app.env": "A=1" }),
      ).toMatchObject({ code: 0 });
    expect(sources()).toHaveLength(2);
    expect(readFileSync(mount("/etc/app.conf"), "utf8")).toBe("two");
    const before = ["/u", "/logs", "/long"].map(mount);
    expect(before.slice(0, 2)).toEqual([join(folder, "mounts", "uploads-app"), join(folder, "logs")]);

    await host.call("compose.rollback", at("shop", {}));
    expect(readFileSync(mount("/etc/app.conf"), "utf8")).toBe("one");
    expect(["/u", "/logs", "/long"].map(mount)).toEqual(before);
    expect(sources()).toHaveLength(2);
    // The variables stay in the release: another slot has another socket folder.
    const kept = readFileSync(join(folder, "releases", releases()[0]!, "compose.yaml"), "utf8");
    expect(kept).toContain('"source": "${KITSHN_LOG_DIR}"');
    expect(kept).toContain('"source": "${KITSHN_SOCKET_DIR}/long"');
  });

  for (const volumes of [
    ["./${DIR}:/dst"],
    ["${UNSET:-./x}:/dst", "${UNSET:-./logs}:/logs"],
    ["./aa:${TGT}", "./bb:/data", "./cc:/z"],
    ["./$$cache:/a", "./with space:/b", "${KITSHN_DATA_DIR}/state:/c", "./logs:/d:ro", "./logs-2:/e"],
  ])
    it(`goes back to the same folders for ${volumes.join(" ")}`, async () => {
      const { back, deploy, folder, mounts, releases } = app("shop", "recreate", {
        DIR: "data",
        TGT: "/data",
      });
      expect(await deploy({ "compose.yml": web(...volumes) })).toMatchObject({ code: 0 });
      const first = mounts();
      await deploy({ "compose.yml": web("./other:/other") });
      await back();
      const sources = (each: Record<string, string>) =>
        Object.entries(each).filter(([target]) => target !== "/run/kitshn");
      expect(sources(mounts())).toEqual(sources(first));
      for (const [, source] of sources(first))
        expect(source).toMatch(/\/apps\/shop\/(data|logs|mounts)(\/|$)/);
      const kept = readFileSync(join(folder, "releases", releases()[1]!, "compose.yaml"), "utf8");
      expect(kept).not.toContain("UNSET");
    });

  it("goes back in the other slot, with the socket folder of that slot", async () => {
    const { back, data, deploy, folder, mounts } = app("shop", "blue-green");
    const same = "${KITSHN_SOCKET_DIR}:${KITSHN_SOCKET_DIR}";
    const files = { "compose.yml": web(same, "./conf:/conf:ro", "./logs:/logs", "./db:/db") };
    const slot = () =>
      (JSON.parse(readFileSync(join(folder, "kitshn.json"), "utf8")) as { activeSlot: string }).activeSlot;
    for (const run of [
      () => deploy({ ...files, "conf/a": "a" }),
      () => deploy({ ...files, "conf/a": "b" }),
      back,
    ]) {
      const before = existsSync(join(folder, "kitshn.json")) ? slot() : null;
      await run();
      expect(slot()).not.toBe(before);
      const sockets = join(appSocketFolder(data, C("shop")), slot());
      expect(mounts()).toMatchObject({
        [sockets]: sockets,
        "/logs": join(folder, "logs"),
        "/db": join(folder, "mounts", "db"),
      });
    }
    expect(readFileSync(join(mounts()["/conf"]!, "a"), "utf8")).toBe("a");
  });

  it("keeps the deploy and its source when the clean-up after it fails", async () => {
    const { deploy, folder, mount, releases } = app();
    const files = { "compose.yml": web("./conf:/conf:ro"), "conf/a": "a" };
    await deploy(files);
    writeFileSync(join(folder, "releases", releases()[0]!, "meta.json"), "{");
    process.env["KITSHN_KEEP_RELEASES"] = "1";
    try {
      expect(await deploy(files)).toMatchObject({
        code: 0,
        out: expect.stringContaining("clean-up after its deploy failed"),
      });
    } finally {
      delete process.env["KITSHN_KEEP_RELEASES"];
    }
    expect(readFileSync(join(mount("/conf"), "a"), "utf8")).toBe("a");
  });

  it("keeps the data of a release from before, which lies in its source folder, as long as the release", async () => {
    const { deploy, host, folder, mount, releases, sources } = app();
    const files = { "compose.yml": web("./data:/data") };
    await deploy(files);
    // The state that the daemon left before this change.
    const [old] = sources();
    mkdirSync(join(folder, old!, "data"));
    writeFileSync(join(folder, old!, "data", "db.sqlite"), "rows");
    const file = join(folder, "releases", releases()[0]!, "compose.yaml");
    const kept = readFileSync(file, "utf8");
    writeFileSync(file, kept.replace("${KITSHN_DATA_DIR}", join(folder, old!, "data")));
    await deploy(files);
    expect(readdirSync(mount("/data"))).toEqual([]);
    await host.call("compose.rollback", at("shop", {}));
    expect(readFileSync(join(mount("/data"), "db.sqlite"), "utf8")).toBe("rows");
  });

  it("starts and goes back with an env file outside of the source only with its exact approval", async () => {
    const { data, deploy, folder, host, releases, sources, commands } = app();
    const compose = (envFile: string, labelFile: string) =>
      `services:\n  web:\n    image: nginx\n    env_file: ${envFile}\n    label_file: ${labelFile}\n    configs: [c]\nconfigs: { c: { file: "\${KITSHN_DATA_DIR}/c.conf" } }\n`;
    const names = ["app.env", "web.labels", "c.conf"];
    mkdirSync(join(folder, "data"), { recursive: true });
    for (const name of names) writeFileSync(join(folder, "data", name), "A=1");
    const own = compose("${KITSHN_ENVIRONMENT}.env", "../web.labels");
    const files = { "deploy/prod.env": "A=1", "web.labels": "a=1" };
    const start = (text: string) => deploy({ ...files, "deploy/compose.yml": text }, "deploy/compose.yml");
    const back = () => host.call("compose.rollback", at("shop", { releaseTag: releases()[1] }));
    // Both files in the source.
    for (let count = 0; count < 2; count++) expect((await start(own)).out).toContain("runs release");
    await back();

    const risks = [
      `env_file:${join(folder, "data", "app.env")}`,
      `label_file:${join(folder, "data", "web.labels")}`,
    ];
    const outside = compose("${KITSHN_DATA_DIR}/app.env", "${KITSHN_DATA_DIR}/web.labels");
    const refused = `(K-818): ${risks.join(", ")}.`;
    expect(await start(outside)).toMatchObject({ code: 1, out: expect.stringContaining(refused) });
    const climbing = compose("${KITSHN_DATA_DIR}/../data/app.env", "../web.labels");
    expect(await start(climbing)).toMatchObject({ code: 1, out: expect.stringContaining(`: ${risks[0]}.`) });
    expect(sources()).toHaveLength(2);

    const allow = (hostAccess: readonly string[]) =>
      setComposeContainment(data, {
        hostAccess: () => hostAccess,
        meshProxies: () => [],
        bridge: () => null,
        places: () => false,
        portHolder: () => null,
        sees: () => false,
      });
    const drop = allow(risks);
    for (let count = 0; count < 2; count++) expect(await start(outside)).toMatchObject({ code: 0 });
    await back();
    drop();
    await expect(back()).rejects.toThrow(refused);

    // Compose itself reads such a file, so it does not run before the check of the path.
    const read = commands().length;
    expect(await start(outside)).toMatchObject({ code: 1, out: expect.stringContaining(refused) });
    expect(commands().slice(read)).toEqual([]);
  });

  it("opens to a rollback only the source of its own release", async () => {
    const { deploy, host, folder, releases } = app();
    const files = { "compose.yml": web("./conf:/conf:ro"), "conf/a": "a" };
    await deploy(files);
    await deploy(files);
    const file = join(folder, "releases", releases()[1]!, "compose.yaml");
    const kept = readFileSync(file, "utf8");
    const [own] = /src-\w+/.exec(kept)!;
    const other = /src-\w+/.exec(
      readFileSync(join(folder, "releases", releases()[0]!, "compose.yaml"), "utf8"),
    )![0];
    const back = () => host.call("compose.rollback", at("shop", { releaseTag: releases()[1] }));
    for (const path of [`${other}/conf`, "kitshn.json", "releases", "."]) {
      // Also a release that names a second source folder gets none of the two.
      const settings = JSON.parse(kept.replace(`${own}/conf`, path)) as object;
      writeFileSync(file, JSON.stringify({ ...settings, "x-own": own }));
      await expect(back(), path).rejects.toThrow("bind:");
    }
    // A link that the app put into its source.
    writeFileSync(file, kept);
    rmSync(join(folder, own, "conf"), { recursive: true });
    symlinkSync(join(folder, "releases"), join(folder, own, "conf"));
    await expect(back()).rejects.toThrow("bind:");
  });

  it("deletes a source folder with the last release that uses it, and leaves none behind", async () => {
    const { deploy, failUp, folder, host, releases, sources } = app();
    const files = { "compose.yml": web("./conf:/conf:ro"), "conf/a": "a" };
    // A deploy that a restart of the daemon interrupted.
    mkdirSync(join(folder, "src-gone00"), { recursive: true });
    for (let count = 0; count < 6; count++) await deploy(files);
    expect(releases()).toHaveLength(5);
    expect(sources()).toHaveLength(5);
    expect(sources()).not.toContain("src-gone00");
    failUp({ code: 1 });
    const before = sources();
    expect((await deploy(files)).code).toBe(1);
    expect(sources()).toEqual(before);
    failUp({});
    // A release that reads nothing of its source needs its folder only while it runs.
    await deploy({ "compose.yml": web("./data:/data") });
    expect(sources()).toHaveLength(5);
    await deploy({ "compose.yml": web("./data:/data") });
    expect(sources()).toHaveLength(4);
    await host.call("compose.remove", at("shop", { volumes: false }));
    expect(sources()).toEqual([]);
    expect(existsSync(join(folder, "data"))).toBe(true);

    await deploy(files);
    const identity = await host.call("compose.release_identity", at("shop", {}));
    await host.call("compose.retire_release", at("shop", identity));
    expect(sources()).toEqual([]);
  });

  it("warns about a writable folder of the source, and leaves a missing file as it is", async () => {
    const { deploy, folder, mount } = app();
    const { code, out } = await deploy({
      "compose.yml": web(
        "./conf:/conf",
        "./ro:/ro:ro",
        "./app.conf:/app.conf",
        "./.env:/.env",
        "./gone.conf:/gone",
      ),
      "conf/a": "a",
      "ro/a": "a",
      "app.conf": "a",
    });
    expect(code).toBe(0);
    expect(out.match(/warning: .*/g)).toEqual([
      "warning: web can write to ./conf, which comes with the source, so the next deploy does not get those changes. Add :ro, or mount a folder that the source does not have.",
    ]);
    for (const target of ["/.env", "/gone"]) expect(mount(target)).toContain("/src-");
    expect(existsSync(join(folder, "mounts"))).toBe(false);
  });

  it("follows no link of the source out of it", async () => {
    const { deploy } = app();
    const files = { "compose.yml": web("./link/new:/x"), "conf/a": "a" };
    expect((await deploy(files, "compose.yml", [["link", "conf"]])).code).toBe(0);
    expect((await deploy(files, "compose.yml", [["link", "gone"]])).out).toContain("target is missing");
  });
});
