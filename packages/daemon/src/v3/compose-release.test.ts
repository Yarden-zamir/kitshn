import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PluginHost } from "./plugin.ts";
import { composePlugin } from "./plugins/compose.ts";
import { appSocketFolder, meshSocketFolder } from "./apphost.ts";
import {
  activeProjectOf,
  freePort,
  keepReleases,
  pinVolumes,
  proxyUpstream,
  readRecord,
  recoverReleases,
  releaseSettings,
  stopProxy,
  withMeshMount,
} from "./plugins/compose-release.ts";
import type { Caller } from "./protocol.ts";
import { C, fakeRunner, owner, tempFolder, type Call } from "./testkit.ts";

const at = (cardId: string, input: unknown, caller: Caller = owner) => ({ cardId: C(cardId), caller, input });
const digest = (char: string) => `sha256:${char.repeat(64)}`;

/** What `docker compose config` gives: interpolated, or with `${VAR}` lines left (`--no-interpolate`). */
const config = (project: string, interpolate: boolean) => ({
  name: project,
  services: {
    web: {
      build: { context: "." },
      environment: { TOKEN: interpolate ? "s3cret" : "${TOKEN}" },
      volumes: [{ type: "volume", source: "db", target: "/data" }],
    },
  },
  volumes: { db: { name: `${project}_db` }, cache: { external: true, name: "shared" } },
});

const deployInput = {
  compose: "services:\n  web:\n    build: .\n",
  env: { TOKEN: "s3cret" },
  recipeKey: "shop",
  environment: "prod",
  hostname: "shop.example.com",
  port: null,
  dump: null,
  commit: "abcdef1234567",
};

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/**
 * A fake Docker. `up` of a project starts an HTTP server on the socket or the port that the slot gets, as an app does,
 * unless `healthy` says no; `ps` and `inspect` give one container per project.
 */
function docker(
  options: { healthy?: (project: string) => boolean; upCode?: number; services?: readonly string[] } = {},
) {
  let image = 0;
  return fakeRunner((command, call) => {
    const project = call.argv[3] ?? "";
    if (command.includes(" config ") && command.endsWith("--format json"))
      return { stdout: JSON.stringify(config(project, !command.includes("--no-interpolate"))) };
    if (command.includes(" up ")) {
      if (options.upCode !== undefined) return { code: options.upCode, stderr: "pull failed" };
      if (options.healthy?.(project) ?? true) {
        const env = call.options?.env ?? {};
        const server = createHttpServer((_request, response) => response.end(project));
        servers.push(server);
        const port = env["KITSHN_PORT"];
        if (port !== undefined && project !== "shop") server.listen(Number(port), "127.0.0.1");
        else {
          rmSync(env["KITSHN_DEFAULT_SOCKET"]!, { force: true });
          server.listen(env["KITSHN_DEFAULT_SOCKET"]);
        }
      }
      return {};
    }
    if (command.includes(" ps -a -q")) return { stdout: `${project}-container\n` };
    if (command.startsWith("docker inspect"))
      return {
        stdout: (options.services ?? ["web"])
          .map((service) => `${service} ${digest(String(++image % 10))}\n`)
          .join(""),
      };
    if (command.includes(" logs ")) return { stdout: `${project} | boom\n` };
  });
}

const upOf = (calls: readonly Call[]) => calls.filter((call) => call.argv.includes("up"));
const commandsOf = (calls: readonly Call[]) => calls.map((call) => call.argv.join(" "));

async function waitListening(path: string) {
  for (let i = 0; i < 50; i++) {
    if (existsSync(path)) return;
    await new Promise((done) => setTimeout(done, 10));
  }
}

describe("compose releases", () => {
  it("keeps a release of a recreate deploy with no value on disk, and reports it", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const result = (await host.call("compose.deploy", at("shop", deployInput))) as {
      deploy: { releaseTag: string; strategy: string; slot: string | null; retainedReleases: string[] };
    };
    const tag = result.deploy.releaseTag;
    expect(tag).toMatch(/^\d{14}-abcdef1-[0-9a-f]{4}$/);
    expect(result.deploy).toMatchObject({ strategy: "recreate", slot: null, retainedReleases: [tag] });
    expect(commandsOf(calls)).toContain(`docker tag ${digest("1")} kitshn-rel/shop:${tag}-web`);
    const kept = readFileSync(join(data, "apps", "shop", "releases", tag, "compose.yaml"), "utf8");
    expect(kept).not.toContain("s3cret");
    const settings = JSON.parse(kept) as { services: { web: Record<string, unknown> }; volumes: object };
    expect(settings.services.web).toMatchObject({
      image: `kitshn-rel/shop:${tag}-web`,
      pull_policy: "never",
      environment: { TOKEN: "${TOKEN}" },
    });
    expect(settings.services.web).not.toHaveProperty("build");
    expect(readRecord(data, C("shop"))).toMatchObject({
      activeRelease: tag,
      releases: [tag],
      activeSlot: null,
    });
  });

  it("reads the settings to keep with no app value in the environment of docker compose", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await host.call("compose.deploy", at("shop", deployInput));
    const keep = calls.find((call) => call.argv.includes("--no-interpolate"));
    // Compose fills a bare `environment: [TOKEN]` from its own environment even with --no-interpolate.
    expect(keep?.options?.env).toEqual({});
  });

  it("tags the image of a one-shot init service that has exited, and keeps an untagged service as it is", async () => {
    const data = tempFolder();
    const { runner, calls } = docker({ services: ["migrate", "web"] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const result = (await host.call("compose.deploy", at("shop", deployInput))) as {
      deploy: { releaseTag: string };
    };
    const tag = result.deploy.releaseTag;
    expect(commandsOf(calls)).toContain("docker compose -p shop ps -a -q");
    expect(commandsOf(calls)).toContain(`docker tag ${digest("1")} kitshn-rel/shop:${tag}-migrate`);
    expect(
      releaseSettings(
        { services: { web: { build: "." }, debug: { build: "./debug", profiles: ["debug"] } } },
        C("shop"),
        "t1",
        new Set(["web"]),
      ),
    ).toEqual({
      services: {
        web: { image: "kitshn-rel/shop:t1-web", pull_policy: "never" },
        debug: { build: "./debug", profiles: ["debug"] },
      },
    });
  });

  it("switches a blue/green socket app with one rename and stops the old slot", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const sockets = appSocketFolder(data, C("shop"));
    await host.call("compose.deploy", at("shop", deployInput));
    await waitListening(join(sockets, "default.sock"));
    const input = {
      ...deployInput,
      strategy: "blue-green",
      healthcheck: { path: "/up", intervalMs: 100, timeoutMs: 2000 },
    };

    const first = (await host.call("compose.deploy", at("shop", input))) as { deploy: { slot: string } };
    expect(first.deploy.slot).toBe("b");
    expect(lstatSync(join(sockets, "default.sock")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(sockets, "default.sock"))).toBe("b/default.sock");
    expect(upOf(calls).at(-1)?.argv).toEqual(
      expect.arrayContaining(["-p", "shop-b", "--wait", "--wait-timeout", "2"]),
    );
    expect(upOf(calls).at(-1)?.options?.env?.["KITSHN_SOCKET_DIR"]).toBe(join(sockets, "b"));
    expect(commandsOf(calls)).toContain("docker compose -p shop down --remove-orphans --timeout 15");
    expect(activeProjectOf(data, C("shop"))).toBe("shop-b");
    // Every slot shares the named volumes from before slots; an external volume stays as it is.
    const stdin = JSON.parse(upOf(calls).at(-1)?.options?.stdin ?? "{}") as {
      volumes: Record<string, { name: string }>;
    };
    expect(stdin.volumes).toEqual({ db: { name: "shop_db" }, cache: { external: true, name: "shared" } });

    await host.call("compose.deploy", at("shop", input));
    expect(readlinkSync(join(sockets, "default.sock"))).toBe("g/default.sock");
    expect(commandsOf(calls)).toContain("docker compose -p shop-b down --remove-orphans --timeout 15");
    expect(commandsOf(calls).some((command) => command.includes("--volumes"))).toBe(false);
    // Logs and restarts go to the slot that serves now.
    await host.call("compose.logs", at("shop", { tail: 10 }));
    expect(commandsOf(calls).at(-1)).toBe("docker compose -p shop-g logs --no-color --tail 10");
  });

  it("keeps the running slot when the new one fails its health check", async () => {
    const data = tempFolder();
    const { runner, calls } = docker({ healthy: (project) => project !== "shop-g" });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const sockets = appSocketFolder(data, C("shop"));
    const input = {
      ...deployInput,
      strategy: "blue-green",
      healthcheck: { intervalMs: 100, timeoutMs: 1000 },
    };
    const first = (await host.call("compose.deploy", at("shop", input))) as {
      deploy: { releaseTag: string };
    };
    const before = readRecord(data, C("shop"));

    await expect(host.call("compose.deploy", at("shop", input))).rejects.toThrow(
      "the health check of shop-g did not pass within 1 s. shop-b still serves.",
    );
    expect(readlinkSync(join(sockets, "default.sock"))).toBe("b/default.sock");
    expect(readRecord(data, C("shop"))).toEqual(before);
    expect(readRecord(data, C("shop"))?.activeRelease).toBe(first.deploy.releaseTag);
    expect(commandsOf(calls)).toContain("docker compose -p shop-g logs --no-color --tail 50");
    expect(commandsOf(calls)).toContain("docker compose -p shop-g down --remove-orphans");
    expect(existsSync(join(data, "apps", "shop", "pending.json"))).toBe(false);
  });

  it("rolls back to the release before the active one with no rebuild, and to a named one", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const tags: string[] = [];
    for (let i = 0; i < 3; i++)
      tags.push(
        ((await host.call("compose.deploy", at("shop", deployInput))) as { deploy: { releaseTag: string } })
          .deploy.releaseTag,
      );

    const back = (await host.call("compose.rollback", at("shop", { env: { TOKEN: "s3cret" } }))) as Record<
      string,
      unknown
    >;
    expect(back).toMatchObject({ releaseTag: tags[1], previousReleaseTag: tags[2], commit: "abcdef1234567" });
    const up = upOf(calls).at(-1);
    expect(up?.argv).not.toContain("--build");
    const file = join(data, "apps", "shop", "releases", tags[1]!, "compose.yaml");
    expect(commandsOf(calls)).toContain(`docker compose -p shop -f ${file} config --format json`);
    expect(up?.options?.env?.["TOKEN"]).toBe("s3cret");
    expect(readRecord(data, C("shop"))).toMatchObject({
      activeRelease: tags[1],
      releases: [tags[2], tags[1], tags[0]],
    });

    await host.call("compose.rollback", at("shop", { releaseTag: tags[0] }));
    expect(readRecord(data, C("shop"))?.activeRelease).toBe(tags[0]);
    await expect(
      host.call("compose.rollback", at("shop", { releaseTag: "20200101000000-gone" })),
    ).rejects.toThrow("keeps no release 20200101000000-gone");
  });

  it("caps each slot of a blue/green preview and its rollback, and keeps no cap in a release (K-906)", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner, cgroup: { runner, platform: "darwin" } })]);
    const input = {
      ...deployInput,
      hostname: "pr-1.example.com",
      strategy: "blue-green",
      healthcheck: { intervalMs: 100, timeoutMs: 2000 },
      previewGroup: "shop",
      previewLimits: { cpus: 1, memoryBytes: 512 * 1024 * 1024 },
    };
    const limitsOf = (call: Call | undefined) =>
      (
        JSON.parse(call?.options?.stdin ?? "{}") as {
          services: Record<string, { deploy?: { resources: { limits: object } } }>;
        }
      ).services["web"]?.deploy?.resources.limits;
    const cap = { cpus: 1, memory: 512 * 1024 * 1024 };
    const tags: string[] = [];
    for (const slot of ["shop-pr-1-b", "shop-pr-1-g"]) {
      const deployed = (await host.call("compose.deploy", at("shop-pr-1", input))) as {
        deploy: { releaseTag: string };
        warning?: string;
      };
      tags.push(deployed.deploy.releaseTag);
      expect(deployed.warning).toContain("even share");
      expect(upOf(calls).at(-1)?.argv).toEqual(expect.arrayContaining(["-p", slot]));
      expect(limitsOf(upOf(calls).at(-1))).toEqual(cap);
    }
    const kept = readFileSync(join(data, "apps", "shop-pr-1", "releases", tags[0]!, "compose.yaml"), "utf8");
    expect(kept).not.toContain("resources");

    await host.call("compose.rollback", at("shop-pr-1", { env: { TOKEN: "s3cret" } }));
    expect(limitsOf(upOf(calls).at(-1))).toEqual(cap);
    expect(readRecord(data, C("shop-pr-1"))).toMatchObject({
      activeRelease: tags[0],
      preview: { group: "shop", mode: "compose-divided" },
    });
  });

  it("keeps the release that a rollback starts when it is past a lowered KITSHN_KEEP_RELEASES", async () => {
    const data = tempFolder();
    const { runner } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const tags: string[] = [];
    for (let i = 0; i < 3; i++)
      tags.push(
        ((await host.call("compose.deploy", at("shop", deployInput))) as { deploy: { releaseTag: string } })
          .deploy.releaseTag,
      );
    process.env["KITSHN_KEEP_RELEASES"] = "2";
    try {
      await host.call("compose.rollback", at("shop", { releaseTag: tags[0] }));
    } finally {
      delete process.env["KITSHN_KEEP_RELEASES"];
    }
    expect(readRecord(data, C("shop"))).toMatchObject({
      activeRelease: tags[0],
      releases: [tags[2], tags[0]],
    });
    expect(existsSync(join(data, "apps", "shop", "releases", tags[0]!))).toBe(true);
    expect(existsSync(join(data, "apps", "shop", "releases", tags[1]!))).toBe(false);
  });

  it("prunes the oldest releases past KITSHN_KEEP_RELEASES", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    process.env["KITSHN_KEEP_RELEASES"] = "2";
    try {
      const tags: string[] = [];
      for (let i = 0; i < 3; i++)
        tags.push(
          ((await host.call("compose.deploy", at("shop", deployInput))) as { deploy: { releaseTag: string } })
            .deploy.releaseTag,
        );
      expect(readRecord(data, C("shop"))?.releases).toEqual([tags[2], tags[1]]);
      expect(existsSync(join(data, "apps", "shop", "releases", tags[0]!))).toBe(false);
      expect(commandsOf(calls)).toContain(`docker image rm kitshn-rel/shop:${tags[0]}-web`);
    } finally {
      delete process.env["KITSHN_KEEP_RELEASES"];
    }
    expect([keepReleases(undefined), keepReleases("0"), keepReleases("99"), keepReleases("x")]).toEqual([
      5, 1, 20, 5,
    ]);
  });

  it("refuses a second op on a card while one runs", async () => {
    const data = tempFolder();
    let release: () => void = () => {};
    const gate = new Promise<void>((done) => (release = done));
    const { runner } = fakeRunner((command) =>
      command.includes(" config ") ? { stdout: JSON.stringify(config("shop", true)) } : undefined,
    );
    const slow = {
      ...runner,
      stream: async (...args: Parameters<typeof runner.stream>) => (await gate, runner.stream(...args)),
    };
    const host = new PluginHost([composePlugin({ data, runner: slow })]);
    const first = host.call("compose.deploy", at("shop", deployInput));
    await new Promise((done) => setTimeout(done, 20));
    await expect(host.call("compose.restart", at("shop", {}))).rejects.toThrow(
      "an op on shop is in progress",
    );
    release();
    await first;
  });

  it("forwards the recipe port of a blue/green port app to the active slot", async () => {
    const data = tempFolder();
    const port = await freePort();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    try {
      const input = {
        ...deployInput,
        port,
        strategy: "blue-green",
        healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
      };
      await host.call("compose.deploy", at("shop", input));
      const slotPort = Number(upOf(calls).at(-1)?.options?.env?.["KITSHN_PORT"]);
      expect(slotPort).not.toBe(port);
      // A new connection goes to the active slot; an open one finishes where it started.
      const get = async () =>
        (await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } })).text();
      expect(await get()).toBe("shop-b");
      await host.call("compose.deploy", at("shop", input));
      expect(await get()).toBe("shop-g");
      expect(host.exposures()[0]).toMatchObject({ service: { kind: "port", port } });
    } finally {
      stopProxy(data, C("shop"));
    }
  });

  it("stops the proxy when a blue/green port app goes back to recreate, so the app takes the recipe port", async () => {
    const data = tempFolder();
    const port = await freePort();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    try {
      const input = {
        ...deployInput,
        port,
        strategy: "blue-green",
        healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
      };
      await host.call("compose.deploy", at("shop", input));
      expect(proxyUpstream(data, C("shop"))).not.toBeNull();
      await host.call("compose.deploy", at("shop", { ...input, strategy: "recreate" }));
      expect(proxyUpstream(data, C("shop"))).toBeNull();
      expect(upOf(calls).at(-1)?.options?.env?.["KITSHN_PORT"]).toBe(String(port));
      expect(readRecord(data, C("shop"))).toMatchObject({ strategy: "recreate", activePort: null });
      expect((await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } })).ok).toBe(true);
    } finally {
      stopProxy(data, C("shop"));
    }
  });

  it("retires only the exact Compose release once and leaves volumes intact", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await host.call("compose.deploy", at("shop", deployInput));
    const identity = await host.call("compose.release_identity", at("shop", {}));
    expect(identity).toEqual({ project: "shop", release: readRecord(data, C("shop"))?.activeRelease });
    await expect(
      host.call("compose.retire_release", at("shop", { project: "shop", release: "other" })),
    ).rejects.toThrow("changed");
    expect(commandsOf(calls).filter((call) => call.includes(" down"))).toEqual([]);
    await host.call("compose.retire_release", at("shop", identity));
    await host.call("compose.retire_release", at("shop", identity));
    expect(commandsOf(calls).filter((call) => call.includes(" down"))).toEqual([
      "docker compose -p shop down",
    ]);
  });

  it("removes every slot, the kept images and the releases, and keeps volumes", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await host.call("compose.deploy", at("shop", deployInput));
    await host.call("compose.remove", at("shop", { volumes: false }));
    for (const project of ["shop", "shop-b", "shop-g"])
      expect(commandsOf(calls)).toContain(`docker compose -p ${project} down --remove-orphans`);
    expect(commandsOf(calls)).toContain("docker image ls --format {{.Repository}}:{{.Tag}} kitshn-rel/shop");
    expect(existsSync(join(data, "apps", "shop", "releases"))).toBe(false);
  });
});

describe("boot recovery", () => {
  function crashed(data: string, linked: boolean) {
    const folder = join(data, "apps", "shop");
    mkdirSync(folder, { recursive: true });
    const sockets = appSocketFolder(data, C("shop"));
    mkdirSync(join(sockets, "g"), { recursive: true });
    writeFileSync(
      join(folder, "kitshn.json"),
      JSON.stringify({
        cardId: "shop",
        hostname: "shop.example.com",
        service: { kind: "unix", path: join(sockets, "default.sock") },
        dump: null,
        strategy: "blue-green",
        activeSlot: "b",
        activeRelease: "20261207000000-old",
        releases: ["20261207000000-old"],
      }),
    );
    writeFileSync(
      join(folder, "pending.json"),
      JSON.stringify({ slot: "g", fromSlot: "b", release: "20261207000100-new", port: null }),
    );
    if (linked) symlinkSync("g/default.sock", join(sockets, "default.sock"));
  }

  it("finishes a cutover that the socket already made", async () => {
    const data = tempFolder();
    crashed(data, true);
    const { runner, commands } = fakeRunner();
    await recoverReleases(
      data,
      runner,
      (cardId) => appSocketFolder(data, cardId),
      () => {},
    );
    expect(readRecord(data, C("shop"))).toMatchObject({
      activeSlot: "g",
      activeRelease: "20261207000100-new",
      releases: ["20261207000100-new", "20261207000000-old"],
    });
    expect(commands()).toEqual(["docker compose -p shop-b down --remove-orphans"]);
    expect(existsSync(join(data, "apps", "shop", "pending.json"))).toBe(false);
  });

  it("removes a slot that never took over", async () => {
    const data = tempFolder();
    crashed(data, false);
    const { runner, commands } = fakeRunner();
    await recoverReleases(
      data,
      runner,
      (cardId) => appSocketFolder(data, cardId),
      () => {},
    );
    expect(readRecord(data, C("shop"))?.activeSlot).toBe("b");
    expect(commands()).toEqual(["docker compose -p shop-g down --remove-orphans"]);
  });
});

describe("compose settings", () => {
  it("gives every service $KITSHN_MESH_SOCKET and binds its folder read-only at /run/kitshn", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await host.call("compose.deploy", at("shop", deployInput));
    const up = upOf(calls).at(-1);
    const folder = meshSocketFolder(data, C("shop"));
    expect(up?.options?.env?.["KITSHN_MESH_SOCKET"]).toBe("/run/kitshn/mesh.sock");
    // The folder exists before `up`, so Docker does not make it as root.
    expect(existsSync(folder)).toBe(true);
    const settings = JSON.parse(up?.options?.stdin ?? "{}") as {
      services: { web: { environment: Record<string, unknown>; volumes: unknown[] } };
    };
    expect(settings.services.web.environment["KITSHN_MESH_SOCKET"]).toBeNull();
    expect(settings.services.web.volumes).toEqual([
      { type: "volume", source: "db", target: "/data" },
      { type: "bind", source: folder, target: "/run/kitshn", read_only: true },
    ]);
  });

  it("keeps a mount that a service has at /run/kitshn already", () => {
    const own = { type: "bind", source: "/elsewhere", target: "/run/kitshn" };
    const settings = JSON.stringify({ services: { a: { volumes: [own] }, b: {} } });
    expect(JSON.parse(withMeshMount(settings, "/m/x"))).toEqual({
      services: {
        a: { volumes: [own] },
        b: { volumes: [{ type: "bind", source: "/m/x", target: "/run/kitshn", read_only: true }] },
      },
    });
  });

  it("pins only generated volume names to the name from before slots", () => {
    expect(
      pinVolumes(
        {
          volumes: {
            db: { name: "shop-b_db" },
            own: { name: "mine" },
            ext: { external: true, name: "x" },
            bare: null,
          },
        },
        C("shop"),
        "shop-b",
      ),
    ).toEqual({
      volumes: {
        db: { name: "shop_db" },
        own: { name: "mine" },
        ext: { external: true, name: "x" },
        bare: { name: "shop_bare" },
      },
    });
  });

  it("drops the build and the project name of a kept release", () => {
    expect(
      releaseSettings(
        { name: "shop-b", services: { web: { build: ".", image: "x" } } },
        C("shop"),
        "t1",
        new Set(["web"]),
      ),
    ).toEqual({
      services: { web: { image: "kitshn-rel/shop:t1-web", pull_policy: "never" } },
    });
  });
});
