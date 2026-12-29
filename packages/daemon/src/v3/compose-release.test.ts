import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PluginHost } from "./plugin.ts";
import { composePlugin } from "./plugins/compose.ts";
import { appSocketFolder, meshSocketFolder } from "./apphost.ts";
import {
  activeProjectOf,
  bindProxy,
  keepReleases,
  pinVolumes,
  proxyUpstream,
  readRecord,
  recoverReleases,
  releaseSettings,
  SOCAT_IMAGE,
  setComposeContainment,
  stopProxy,
  withMeshMount,
} from "./plugins/compose-release.ts";
import type { CardId, MeshProxyTarget } from "@kitshn/core/client";
import type { BridgeInfo } from "./mesh.ts";
import type { Caller } from "./protocol.ts";
import type { Ran } from "./run.ts";
import { C, deployApp, fakeRunner, owner, recipePort, tempFolder, until, type Call } from "./testkit.ts";

const at = (cardId: string, input: unknown, caller: Caller = owner) => ({ cardId: C(cardId), caller, input });
const digest = (char: string) => `sha256:${char.repeat(64)}`;

/** What `docker compose config` gives: interpolated, or with `${VAR}` lines left (`--no-interpolate`). */
const config = (project: string, interpolate: boolean, external = false, port?: string) => ({
  name: project,
  services: {
    web: {
      build: { context: "." },
      environment: { TOKEN: interpolate ? "s3cret" : "${TOKEN}" },
      volumes: [{ type: "volume", source: "db", target: "/data" }],
      ...(port === undefined
        ? {}
        : { ports: [{ host_ip: "127.0.0.1", target: 80, published: port, protocol: "tcp" }] }),
    },
  },
  volumes: {
    db: { name: `${project}_db` },
    ...(external ? { cache: { external: true, name: "shared" } } : {}),
  },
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

/** The name of an image of `shop`, which has a part that only this machine knows. */
const ownImage = (data: string, name: string) =>
  `kitshn-rel/shop:${JSON.parse(readFileSync(join(data, "apps", "shop", "image-key.json"), "utf8"))}-${name}`;

const servers: Server[] = [];
const containments: Array<() => void> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const drop of containments.splice(0)) drop();
});

/** K-818: what the daemon would tell the rollouts of `data` (daemon.ts). */
function containment(
  data: string,
  options: {
    readonly hostAccess?: readonly string[];
    readonly portHolder?: (port: number, cardId: CardId) => CardId | null;
    readonly sees?: (cardId: CardId) => boolean;
    readonly proxies?: readonly MeshProxyTarget[];
    readonly bridge?: BridgeInfo | null;
    readonly platform?: NodeJS.Platform;
    /** The cards that kitshn places here. */
    readonly places?: readonly string[];
  } = {},
) {
  containments.push(
    setComposeContainment(data, {
      hostAccess: () => options.hostAccess ?? [],
      meshProxies: () => options.proxies ?? [],
      bridge: () => options.bridge ?? null,
      places: (cardId) => options.places?.includes(cardId) ?? false,
      portHolder: options.portHolder ?? (() => null),
      sees: options.sees ?? (() => false),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    }),
  );
}

/**
 * A fake Docker. `up` of a project starts an HTTP server on the socket or the port that the slot gets, as an app does,
 * unless `healthy` says no; `ps` and `inspect` give one container per project.
 */
function docker(
  options: {
    healthy?: (project: string) => boolean;
    upCode?: number;
    services?: readonly string[];
    /** The settings use the external volume `shared`, which needs the approval `volume:shared` (K-818). */
    external?: boolean;
  } = {},
) {
  let image = 0;
  return fakeRunner((command, call) => {
    const project = call.argv[3] ?? "";
    if (command.includes(" config ") && command.endsWith("--format json"))
      return {
        stdout: JSON.stringify(
          config(
            project,
            !command.includes("--no-interpolate"),
            options.external,
            call.options?.env?.["KITSHN_PORT"],
          ),
        ),
      };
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

/** `docker()` whose `docker ps` lists the projects of `runs`. A `down` of one in `stuck` fails. */
function dockerWith(runs: readonly string[], stuck: ReadonlySet<string> = new Set()) {
  const fake = docker();
  const runner: typeof fake.runner = {
    ...fake.runner,
    run: async (argv, options) => {
      if (argv[1] === "ps") {
        const listed = runs.some((run) => argv.at(-1)?.endsWith(`project=${run}`));
        return { code: 0, stdout: listed ? "cid\n" : "", stderr: "" };
      }
      if (argv.at(-1) === "cid") return { code: 0, stdout: "[]", stderr: "" };
      const ran = await fake.runner.run(argv, options);
      return argv[4] === "down" && stuck.has(argv[3]!) ? { ...ran, code: 1, stderr: "busy" } : ran;
    },
  };
  return { runner, calls: fake.calls };
}

const upOf = (calls: readonly Call[]) => calls.filter((call) => call.argv.includes("up"));
const commandsOf = (calls: readonly Call[]) => calls.map((call) => call.argv.join(" "));

describe("what belongs to another app on the machine (K-824)", () => {
  const web = (more: object, top: object = {}) => ({
    services: { web: { image: "nginx", ...more } },
    ...top,
  });
  const published = (port: number | string) => ({
    ports: [{ host_ip: "127.0.0.1", target: 80, published: String(port) }],
  });
  /** Docker with one image and one volume that Compose made for the project `notes`. */
  const deploys = async (
    settings: object,
    more: object = {},
    approved: Parameters<typeof containment>[1] = {},
    cardId = "shop",
  ) => {
    const data = tempFolder();
    containment(data, approved);
    const { runner, calls } = fakeRunner((command) => {
      if (command.includes(" config ")) return { stdout: JSON.stringify(settings) };
      if (command.startsWith("docker ps -a") && command.endsWith("project=notes")) return { stdout: "cid\n" };
      const kind = /^docker (image|volume) inspect/.exec(command)?.[1];
      if (kind === undefined) return;
      const name = command.split(" ").at(-1)!;
      if (/^(notes-web|shop_api_db)$/.test(name))
        return { stdout: JSON.stringify({ "com.docker.compose.project": "notes" }) };
      return name === "broken"
        ? { code: 1, stderr: "permission denied" }
        : { code: 1, stderr: `Error: No such ${kind}: ${name}` };
    });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const said = await deployApp(host, at(cardId, { ...deployInput, ...more })).then(
      () => "runs",
      (error: Error) => error.message,
    );
    expect(upOf(calls)).toHaveLength(said === "runs" ? 1 : 0);
    return { said, calls };
  };

  it("needs an approval for a port that it does not publish, or that another card has", async () => {
    const port = { port: 8080 };
    expect((await deploys(web(published(8080)), port)).said).toBe("runs");
    expect((await deploys(web(published("8000-8090")), port, { hostAccess: ["ports"] })).said).toBe("runs");
    expect((await deploys(web({}), port)).said).toContain("(K-818): port:8080.");
    expect((await deploys(web({}), port, { hostAccess: ["port:8080"] })).said).toBe("runs");
    const portHolder = (asked: number, cardId: CardId) =>
      asked === 8080 && cardId === "shop" ? C("notes") : null;
    const taken = web(published(8080));
    const hidden = (await deploys(taken, port, { portHolder })).said;
    expect(hidden).toContain("(K-818): port:8080.");
    expect(hidden).not.toContain("notes");
    const sees = (cardId: CardId) => cardId === "notes";
    expect((await deploys(taken, port, { portHolder, sees })).said).toContain(
      "The card notes has this port.",
    );
    expect((await deploys(taken, port, { portHolder, hostAccess: ["port:8080"] })).said).toBe("runs");
  });

  it("needs an approval for an image or a volume that Compose made for another app", async () => {
    expect((await deploys(web({ image: "notes-web" }))).said).toContain("(K-818): image:notes-web.");
    const volume = web({}, { volumes: { api_db: { name: "shop_api_db" } } });
    expect((await deploys(volume)).said).toContain("(K-818): volume:shop_api_db.");
    const hostAccess = ["image:notes-web", "volume:shop_api_db"];
    const both = web({ image: "notes-web" }, { volumes: { api_db: { name: "shop_api_db" } } });
    expect((await deploys(both, {}, { hostAccess })).said).toBe("runs");
    // The app that they were made for.
    expect((await deploys(web({ image: "notes-web" }), {}, {}, "notes")).said).toBe("runs");
    // Docker did not say whose it is.
    expect((await deploys(web({ image: "broken" }))).said).toContain(
      "cannot look at the Docker image broken",
    );
  });

  it("gives what it builds a name that no other app can know, whatever the Compose file says (K-825)", async () => {
    const settings = {
      services: {
        web: { build: { context: ".", tags: ["shop-web:old"] }, image: "shop-web" },
        api: { build: { context: "./api" } },
        worker: { image: "shop-web:latest" },
        job: { image: "shop-api" },
        db: { image: "postgres:17" },
      },
    };
    const { said, calls } = await deploys(settings);
    expect(said).toBe("runs");
    const { services } = JSON.parse(upOf(calls)[0]!.options!.stdin!);
    const { image } = services.web;
    expect(image).toMatch(/^kitshn-rel\/shop:[0-9a-f]{32}-build-app-web$/);
    expect(services.worker.image).toBe(image);
    expect(services.api.image).toBe(image.replace(/web$/, "api"));
    expect(services.job.image).toBe(services.api.image);
    expect(services.db.image).toBe("postgres:17");
    expect(services.web.build).toEqual({ context: "." });
    const other = JSON.parse(upOf((await deploys(settings)).calls)[0]!.options!.stdin!).services.web.image;
    expect(other).not.toBe(image);
  });

  describe("a service that builds on the image of another one of the same file (K-825)", () => {
    const from = (inline: string, more: object = {}) => ({
      build: { context: ".", dockerfile_inline: inline, ...more },
    });
    const settings = {
      services: {
        web: from("ARG BASE=shop-base\nFROM node:24 AS deps\nFROM ${BASE}:latest\nCOPY --from=deps /a /a\n"),
        "shop-base": { ...from("FROM shop-root:1 AS shop-tools\nFROM shop-tools\n"), image: "shop-base" },
        root: { ...from("FROM node:24\n"), image: "shop-root:1" },
        api: from("FROM scratch\nCOPY --from=shop-base /b /b\n", {
          additional_contexts: { "shop-base": "./own" },
        }),
      },
    };
    const deploysOn = async (version: string, given: object = settings) => {
      const data = tempFolder();
      containment(data);
      const { runner, calls } = fakeRunner((command) =>
        command.includes(" config ")
          ? { stdout: JSON.stringify(given) }
          : command.includes("compose version")
            ? { stdout: version }
            : undefined,
      );
      const host = new PluginHost([composePlugin({ data, runner })]);
      const said = await deployApp(host, at("shop", deployInput)).then(
        () => "runs",
        (error: Error) => error.message,
      );
      return { said, calls };
    };

    it("builds the shared ones first and points at them by their new name", async () => {
      const { said, calls } = await deploysOn("2.17.3\n", { services: { ...settings.services } });
      expect(said).toBe("runs");
      const steps = calls.filter(({ argv }) => argv.includes("build") || argv.includes("up"));
      expect(steps.map(({ argv }) => argv.slice(argv.indexOf("-") + 1).slice(0, 2))).toEqual([
        ["build", "root"],
        ["build", "shop-base"],
        ["up", "-d"],
      ]);
      const { services } = JSON.parse(steps.at(-1)!.options!.stdin!);
      expect(services.web.build.additional_contexts).toEqual({
        "shop-base": `docker-image://${services["shop-base"].image}`,
      });
      expect(services["shop-base"].build.additional_contexts).toEqual({
        "shop-root:1": `docker-image://${services.root.image}`,
      });
      // What the Compose file says itself stays.
      expect(services.api.build.additional_contexts).toEqual({ "shop-base": "./own" });
      expect(services.root.build.additional_contexts).toBeUndefined();
    });

    it("says before anything starts that the Docker Compose of the machine is too old for it", async () => {
      const { said, calls } = await deploysOn("v2.16.0");
      expect(said).toContain("needs Docker Compose 2.17, and this machine has v2.16.0");
      expect(calls.some(({ argv }) => argv.includes("build") || argv.includes("up"))).toBe(false);
      // Every other app builds there as before, and nobody asks for the version.
      const plain = await deploysOn("v2.16.0", { services: { web: from("FROM node:24\n") } });
      expect(plain.said).toBe("runs");
      expect(plain.calls.some(({ argv }) => argv.includes("version"))).toBe(false);
    });
  });

  it("gives a proxy or a certificate of the app to its containers, and not to the Docker program", async () => {
    const env = { HTTPS_PROXY: "http://proxy:$1", SSL_CERT_FILE: "/ca.pem", TOKEN: "s3cret" };
    const settings = web({
      image: undefined,
      environment: { HTTPS_PROXY: null, TOKEN: null },
      build: { context: ".", args: { SSL_CERT_FILE: null, OWN: "x" } },
    });
    const { said, calls } = await deploys(settings, { env });
    expect(said).toBe("runs");
    const { options } = upOf(calls)[0]!;
    expect(Object.keys(options!.env!)).toContain("TOKEN");
    expect(Object.keys(options!.env!)).not.toContain("HTTPS_PROXY");
    expect(Object.keys(options!.env!)).not.toContain("SSL_CERT_FILE");
    const sent = JSON.parse(options!.stdin!).services.web;
    expect(sent.environment).toMatchObject({ HTTPS_PROXY: "http://proxy:$$1", TOKEN: null });
    expect(sent.build.args).toEqual({ SSL_CERT_FILE: "/ca.pem", OWN: "x" });
  });
});

describe("what an app keeps, and what stays with another one (K-824, K-825)", () => {
  /** Docker where an image can have a label of Compose, and a tag takes the labels along. */
  const machine = (
    settings: () => object,
    labels: Record<string, string>,
    approved: Parameters<typeof containment>[1] = {},
    contained: readonly string[] = [],
  ) => {
    const data = tempFolder();
    containment(data, approved);
    const { runner, calls } = fakeRunner((command) => {
      if (command.includes(" config ")) {
        const file = /-f (\S+)/.exec(command)?.[1];
        if (file?.includes("/releases/")) return { stdout: readFileSync(file, "utf8") };
        return { stdout: JSON.stringify(settings()) };
      }
      if (command.startsWith("docker ps -a -q --filter"))
        return { stdout: contained.some((each) => command.endsWith("project=" + each)) ? "cid\n" : "" };
      if (command.includes(" ps -a -q")) return { stdout: "one\n" };
      if (command.startsWith("docker inspect")) return { stdout: `web ${digest("1")}\n` };
      if (command.includes(" up "))
        return {
          stdout:
            "naming to docker.io/" +
            JSON.parse(calls.at(-1)?.options?.stdin ?? "{}").services?.web?.image +
            " done\n",
        };
      const kind = /^docker (image|volume) inspect/.exec(command)?.[1];
      if (kind === undefined) return;
      const name = command.split(" ").at(-1)!;
      const made = name.startsWith("kitshn-rel/") ? labels["kept"] : labels[name];
      return made === undefined
        ? { code: 1, stderr: `Error: No such ${kind}: ${name}` }
        : { stdout: JSON.stringify({ "com.docker.compose.project": made }) };
    });
    return { data, calls, host: new PluginHost([composePlugin({ data, runner })]) };
  };
  const result = (work: Promise<unknown>) =>
    work.then(
      () => "runs",
      (error: Error) => error.message,
    );

  it("goes on with an image that a build server made with Compose, and rolls back to it", async () => {
    const image = "ghcr.io/acme/web:1";
    const { host } = machine(() => ({ services: { web: { image } } }), { [image]: "acme", kept: "acme" });
    expect.soft(await result(deployApp(host, at("shop", deployInput)))).toBe("runs");
    const later = machine(() => ({ services: { web: { image } } }), { kept: "acme" });
    // Its first deploy pulls the image, so nothing was there to look at.
    expect.soft(await result(deployApp(later.host, at("shop", deployInput)))).toBe("runs");
    expect.soft(await result(deployApp(later.host, at("shop", deployInput)))).toBe("runs");
    expect.soft(await result(later.host.call("compose.rollback", at("shop", { env: {} })))).toBe("runs");
  });

  it("rolls back to a release with an approved image of another app", async () => {
    const { host } = machine(
      () => ({ services: { web: { image: "notes-web" } } }),
      { "notes-web": "notes", kept: "notes" },
      { hostAccess: ["image:notes-web"] },
      ["notes"],
    );
    expect(await result(deployApp(host, at("shop", deployInput)))).toBe("runs");
    expect(await result(deployApp(host, at("shop", deployInput)))).toBe("runs");
    expect(await result(host.call("compose.rollback", at("shop", { env: {} })))).toBe("runs");
  });

  it("takes no port that its containers do not have where visitors arrive", async () => {
    const ports = (more: object, service: object = {}) => ({
      services: {
        web: {
          image: "nginx",
          ports: [{ host_ip: "127.0.0.1", target: 80, published: "8080", protocol: "tcp", ...more }],
          ...service,
        },
      },
    });
    const said = (settings: object) =>
      result(deployApp(machine(() => settings, {}).host, at("shop", { ...deployInput, port: 8080 })));
    expect.soft(await said(ports({}))).toBe("runs");
    expect.soft(await said(ports({ protocol: "udp" }))).toContain("port:8080");
    expect.soft(await said(ports({ host_ip: "::1" }))).toContain("port:8080");
    expect.soft(await said(ports({}, { deploy: { replicas: 0 } }))).toContain("port:8080");
    expect.soft(await said(ports({}, { scale: 0 }))).toContain("port:8080");
  });

  it("counts the app shop-b as another app than shop", async () => {
    const { host } = machine(
      () => ({ services: { web: { image: "shop-b-web" } } }),
      { "shop-b-web": "shop-b" },
      { places: ["shop-b"] },
    );
    expect(await result(deployApp(host, at("shop", deployInput)))).toContain("image:shop-b-web");
  });

  it("does not say the name of what it built", async () => {
    const { host, data } = machine(() => ({ services: { web: { build: { context: "." } } } }), {});
    const { out } = await deployApp(host, at("shop", deployInput));
    const key = JSON.parse(readFileSync(join(data, "apps", "shop", "image-key.json"), "utf8"));
    expect(out).toContain("naming to docker.io/kitshn-rel/shop:");
    expect(out).not.toContain(key);
  });
});

describe("compose releases", () => {
  it("keeps a release of a recreate deploy with no value on disk, and reports it", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const result = await deployApp(host, at("shop", deployInput));
    const tag = result.deploy.releaseTag;
    expect(tag).toMatch(/^\d{14}-abcdef1-[0-9a-f]{4}$/);
    expect(result.deploy).toMatchObject({ strategy: "recreate", slot: null, retainedReleases: [tag] });
    expect(commandsOf(calls)).toContain(`docker tag ${digest("1")} ${ownImage(data, `${tag}-web`)}`);
    const kept = readFileSync(join(data, "apps", "shop", "releases", tag, "compose.yaml"), "utf8");
    expect(kept).not.toContain("s3cret");
    const settings = JSON.parse(kept) as { services: { web: Record<string, unknown> }; volumes: object };
    expect(settings.services.web).toMatchObject({
      image: ownImage(data, `${tag}-web`),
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
    await deployApp(host, at("shop", deployInput));
    const keep = calls.find((call) => call.argv.includes("--no-interpolate"));
    // Compose fills a bare `environment: [TOKEN]` from its own environment even with --no-interpolate.
    expect(keep?.options?.env).toEqual({});
  });

  it("tags the image of a one-shot init service that has exited, and keeps an untagged service as it is", async () => {
    const data = tempFolder();
    const { runner, calls } = docker({ services: ["migrate", "web"] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const result = await deployApp(host, at("shop", deployInput));
    const tag = result.deploy.releaseTag;
    expect(commandsOf(calls)).toContain("docker compose -p shop ps -a -q");
    expect(commandsOf(calls)).toContain(`docker tag ${digest("1")} ${ownImage(data, `${tag}-migrate`)}`);
    expect(
      releaseSettings(
        { services: { web: { build: "." }, debug: { build: "./debug", profiles: ["debug"] } } },
        new Map([["web", "kitshn-rel/shop:t1-web"]]),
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
    const { runner, calls } = docker({ external: true });
    // K-818: the external volume runs only with the exact approval of the owner.
    containment(data, { hostAccess: ["volume:shared"] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const sockets = appSocketFolder(data, C("shop"));
    await deployApp(host, at("shop", deployInput));
    await until(() => existsSync(join(sockets, "default.sock")), "the socket of the app");
    const input = {
      ...deployInput,
      strategy: "blue-green",
      healthcheck: { path: "/up", intervalMs: 100, timeoutMs: 2000 },
    };

    const first = await deployApp(host, at("shop", input));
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

    await deployApp(host, at("shop", input));
    expect(readlinkSync(join(sockets, "default.sock"))).toBe("g/default.sock");
    expect(commandsOf(calls)).toContain("docker compose -p shop-b down --remove-orphans --timeout 15");
    expect(commandsOf(calls).some((command) => command.includes("--volumes"))).toBe(false);
    // Logs and restarts go to the slot that serves now.
    await host.call("compose.logs", at("shop", { tail: 10 }));
    expect(commandsOf(calls).at(-1)).toBe("docker compose -p shop-g logs --no-color --tail 10");
  });

  it.each([
    { strategy: "blue-green", slot: "b", runs: ["shop", "shop-g"], port: 0 },
    { strategy: "blue-green", slot: "b", runs: ["shop-g"], port: null },
    { strategy: "recreate", slot: null, runs: ["shop-b"], port: null },
  ])("stops the slots $runs that a deleted data folder left behind ($strategy)", async (each) => {
    const data = tempFolder();
    const { runner, calls } = dockerWith(each.runs);
    const host = new PluginHost([composePlugin({ data, runner })]);
    const port = each.port === null ? null : await recipePort(data);
    const result = (await deployApp(
      host,
      at("shop", {
        ...deployInput,
        port,
        strategy: each.strategy,
        healthcheck: { path: "/up", intervalMs: 100, timeoutMs: 2000 },
      }),
    )) as { deploy: { slot: string | null } };
    expect(result.deploy.slot).toBe(each.slot);
    const commands = commandsOf(calls);
    const up = commands.findIndex((command) => command.includes(" up "));
    for (const run of each.runs)
      expect(
        commands.lastIndexOf(`docker compose -p ${run} down --remove-orphans --timeout 15`),
      ).toBeGreaterThan(up);
    expect(commands.some((command) => command.includes("--volumes"))).toBe(false);
  });

  it("stops a slot at the next deploy when its stop failed", async () => {
    const data = tempFolder();
    const stuck = new Set(["shop-g"]);
    const { runner, calls } = dockerWith(["shop-g"], stuck);
    const host = new PluginHost([composePlugin({ data, runner })]);
    const stops = () =>
      commandsOf(calls).filter((command) => command.startsWith("docker compose -p shop-g down")).length;
    await deployApp(host, at("shop", deployInput));
    expect(stops()).toBe(1);
    stuck.clear();
    // This deploy has a record of the app, and no note of the slot.
    await deployApp(host, at("shop", deployInput));
    expect(stops()).toBe(2);
  });

  describe("two apps with the names shop and shop-b", () => {
    const blueGreen = {
      ...deployInput,
      strategy: "blue-green",
      healthcheck: { path: "/up", intervalMs: 100, timeoutMs: 2000 },
    };
    const touches = (calls: readonly Call[], project: string) =>
      commandsOf(calls).filter((command) => command.includes(`-p ${project} `));

    // The other app has a record here, or only kitshn knows it, after somebody deleted the data folder.
    it.each(["record", "placed"])("never touches the project of the other app (%s)", async (known) => {
      const data = tempFolder();
      const { runner, calls } = dockerWith(["shop", "shop-b", "shop-g"]);
      containment(data, { places: ["shop", "shop-b"] });
      const host = new PluginHost([composePlugin({ data, runner })]);
      if (known === "record") await deployApp(host, at("shop-b", deployInput));
      const start = calls.length;
      await deployApp(host, at("shop", deployInput));
      await deployApp(host, at("shop", deployInput));
      await host.call("compose.remove", at("shop", { volumes: true }));
      const own = calls.slice(start);
      expect(touches(own, "shop-b")).toEqual([]);
      expect(commandsOf(own)).toContain("docker compose -p shop-g down --remove-orphans --timeout 15");
      expect(commandsOf(own)).toContain("docker compose -p shop down --remove-orphans --volumes");
      if (known === "record") {
        // The other app still deploys and goes with its own project.
        await deployApp(host, at("shop-b", deployInput));
        await host.call("compose.remove", at("shop-b", { volumes: true }));
        expect(commandsOf(calls)).toContain("docker compose -p shop-b down --remove-orphans --volumes");
      }
    });

    it("removes what `down` left only if both its label and its name are of the app", async () => {
      const data = tempFolder();
      const fake = docker();
      const runner: typeof fake.runner = {
        ...fake.runner,
        run: async (argv, options) => {
          const ran = await fake.runner.run(argv, options);
          // Its container has two volumes, and the one without a name is from the container before.
          if (argv[1] === "ps")
            return { ...ran, stdout: argv.at(-1)?.endsWith("project=shop-b") ? "cid" : "" };
          if (argv[1] === "inspect" && argv.at(-1) === "cid")
            return {
              ...ran,
              stdout: argv[3] === "{{json .Mounts}}" ? "[]" : `\nshop-b_db\n${nameless}\n${adopted}\n`,
            };
          if (argv[2] !== "ls" || !argv.at(-1)?.endsWith("project=shop-b")) return ran;
          // `shop_db` is the data of an app `shop` that ran in its slot b, and went without its data.
          const [volumes, images] = [
            ["shop_db", "shop-b_db", "shop-b_old", "shop-b_approved", "orders"],
            ["shop-b-web:latest", "shop-b-web:v2", "shop-b-registry.example.com/web:latest", "web:latest"],
          ];
          return { ...ran, stdout: (argv[1] === "volume" ? volumes : images).join("\n") };
        },
      };
      const [nameless, adopted] = ["0f".repeat(32), "1e".repeat(32)];
      containment(data, { hostAccess: ["volume:shop-b_approved", "volume:orders", `volume:${adopted}`] });
      const host = new PluginHost([composePlugin({ data, runner })]);
      await deployApp(host, at("shop-b", deployInput));
      await host.call("compose.remove", at("shop-b", { volumes: true }));
      const removed = (kind: string) =>
        commandsOf(fake.calls).filter((command) => command.startsWith(`docker ${kind} rm`));
      expect(removed("volume")).toEqual([`docker volume rm --force shop-b_db shop-b_old ${nameless}`]);
      expect([...new Set(removed("image"))]).toEqual(["docker image rm shop-b-web:latest"]);
    });

    it("removes only the link of a folder that a person moved to another disk", async () => {
      const data = tempFolder();
      const disk = tempFolder();
      const { runner } = docker();
      const host = new PluginHost([composePlugin({ data, runner })]);
      mkdirSync(join(data, "apps"));
      writeFileSync(join(disk, "own.txt"), "1");
      symlinkSync(disk, join(data, "apps", "shop"));
      await host.call("compose.remove", at("shop", { volumes: true }));
      expect([existsSync(join(data, "apps", "shop")), existsSync(join(disk, "own.txt"))]).toEqual([
        false,
        true,
      ]);
    });

    // Root may delete everything, so there is nothing to see.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "deletes files of root with a container, and a second try still names the release",
      async () => {
        const data = tempFolder();
        const locked = join(data, "apps", "shop", "data", "pg");
        const fake = docker();
        let helper = 1;
        const runner: typeof fake.runner = {
          ...fake.runner,
          run: async (argv, options) => {
            if (argv[1] !== "run") return fake.runner.run(argv, options);
            if (helper === 0) {
              expect(argv).toContain(`${join(data, "apps", "shop", "data")}:/s`);
              chmodSync(locked, 0o700);
            }
            return { code: helper, stdout: "", stderr: "no route to the registry" };
          },
        };
        const host = new PluginHost([composePlugin({ data, runner })]);
        const { deploy } = await deployApp(host, at("shop", deployInput));
        mkdirSync(locked);
        writeFileSync(join(locked, "rows"), "1");
        chmodSync(locked, 0o500);
        const remove = () => host.call("compose.remove", at("shop", { volumes: true }));
        await expect(remove()).rejects.toThrow("no route to the registry");
        expect(existsSync(join(locked, "rows"))).toBe(true);
        helper = 0;
        expect(await remove()).toEqual({ removedRelease: deploy.releaseTag });
        expect(existsSync(join(data, "apps", "shop"))).toBe(false);
      },
    );

    it("backs up no volume of the other app", async () => {
      const data = tempFolder();
      const { runner, calls } = docker();
      const plugin = composePlugin({ data, runner });
      const host = new PluginHost([plugin]);
      await deployApp(host, at("shop-b", deployInput));
      await deployApp(host, at("shop", deployInput));
      await plugin.backup?.(C("shop"));
      const listed = commandsOf(calls).filter(
        (command) => command.startsWith("docker volume ls") && !command.includes(" inspect "),
      );
      expect(listed.map((command) => command.split("project=")[1])).toEqual(["shop", "shop-g"]);
    });

    it("refuses a blue/green deploy that needs the name of the other app, before anything starts", async () => {
      const data = tempFolder();
      const { runner, calls } = dockerWith(["shop-b"]);
      containment(data, { places: ["shop", "shop-b"] });
      const host = new PluginHost([composePlugin({ data, runner })]);
      const refused = deployApp(host, at("shop", blueGreen));
      await expect(refused).rejects.toThrow(
        "kitshn did not deploy shop: its blue/green deploy needs the Docker project shop-b, which belongs to the app shop-b",
      );
      expect(calls).toEqual([]);
    });

    it("refuses the first deploy of an app whose name is a slot in use, and its removal keeps the slot", async () => {
      const data = tempFolder();
      const { runner, calls } = docker();
      containment(data, { places: ["shop"] });
      const host = new PluginHost([composePlugin({ data, runner })]);
      await deployApp(host, at("shop", blueGreen));
      containment(data, { places: ["shop", "shop-b"] });
      const start = calls.length;
      await expect(deployApp(host, at("shop-b", deployInput))).rejects.toThrow(
        "kitshn did not deploy shop-b: it needs the Docker project shop-b, which belongs to the app shop",
      );
      await host.call("compose.remove", at("shop-b", { volumes: true }));
      expect(touches(calls.slice(start), "shop-b")).toEqual([]);
      // The app that uses the slots goes on.
      await deployApp(host, at("shop", blueGreen));
      expect(activeProjectOf(data, C("shop"))).toBe("shop-g");
      expect(commandsOf(calls)).toContain("docker compose -p shop-b down --remove-orphans --timeout 15");
    });

    /** The host of `fake`, which runs `then` once in the middle of the first command that contains `part`. */
    const during = (data: string, fake: ReturnType<typeof dockerWith>, part: string, then: () => unknown) => {
      let ran = false;
      const pause = async (argv: readonly string[]) => {
        if (ran || !argv.join(" ").includes(part)) return;
        ran = true;
        await then();
      };
      const runner: typeof fake.runner = {
        ...fake.runner,
        run: async (argv, options) => {
          await pause(argv);
          return fake.runner.run(argv, options);
        },
        stream: async (argv, ...rest) => {
          await pause(argv);
          return fake.runner.stream(argv, ...rest);
        },
      };
      return new PluginHost([composePlugin({ data, runner })]);
    };
    const busy = (app: string, project: string) =>
      `an op on ${app} uses the Docker project ${project}; try again when it ends`;

    it("holds a slot from the check to the end, also against an app that kitshn places meanwhile", async () => {
      const data = tempFolder();
      const fake = dockerWith([]);
      containment(data, { places: ["shop"] });
      const host = during(data, fake, " config ", async () => {
        containment(data, { places: ["shop", "shop-b"] });
        for (const run of [
          () => deployApp(host, at("shop-b", deployInput)),
          () => host.call("compose.remove", at("shop-b", { volumes: true })),
        ])
          await expect(run()).rejects.toThrow(busy("shop", "shop-b"));
      });
      await deployApp(host, at("shop", blueGreen));
      expect(activeProjectOf(data, C("shop"))).toBe("shop-b");
      expect(upOf(fake.calls).map((call) => call.argv[3])).toEqual(["shop-b"]);
      expect(commandsOf(fake.calls).filter((command) => command.includes("-p shop-b down"))).toEqual([]);
      await expect(deployApp(host, at("shop-b", deployInput))).rejects.toThrow(
        "which belongs to the app shop",
      );
    });

    it("gives the names back when a deploy fails", async () => {
      const data = tempFolder();
      const { runner } = docker({ healthy: (project) => project !== "shop-b" });
      const host = new PluginHost([composePlugin({ data, runner })]);
      await expect(
        deployApp(
          host,
          at("shop", { ...blueGreen, healthcheck: { path: "/up", intervalMs: 100, timeoutMs: 1000 } }),
        ),
      ).rejects.toThrow("the health check of shop-b did not pass");
      await deployApp(host, at("shop-b", deployInput));
      expect(activeProjectOf(data, C("shop-b"))).toBe("shop-b");
    });

    it("stops a slot that was left over before an app of its name starts, never after", async () => {
      const data = tempFolder();
      const fake = dockerWith(["shop-b-g"]);
      containment(data, { places: ["shop-b"] });
      const host = during(data, fake, " up ", async () => {
        containment(data, { places: ["shop-b", "shop-b-g"] });
        await expect(deployApp(host, at("shop-b-g", deployInput))).rejects.toThrow(
          busy("shop-b", "shop-b-g"),
        );
      });
      await deployApp(host, at("shop-b", deployInput));
      await deployApp(host, at("shop-b-g", deployInput));
      expect(
        commandsOf(fake.calls).flatMap(
          (command) => /-p shop-b-g (?:.* )?(up|down)\b/.exec(command)?.[1] ?? [],
        ),
      ).toEqual(["down", "up"]);
    });

    it("leaves a project alone that another app starts now", async () => {
      const data = tempFolder();
      const fake = dockerWith(["shop-b"]);
      // Without a word from kitshn, only the running deploy tells that the project is not a slot of `shop`.
      const host = during(data, fake, "-p shop-b --project-directory", () =>
        deployApp(host, at("shop", deployInput)),
      );
      await deployApp(host, at("shop-b", deployInput));
      expect(upOf(fake.calls).map((call) => call.argv[3])).toEqual(["shop", "shop-b"]);
      expect(commandsOf(fake.calls).filter((command) => command.includes("-p shop-b down"))).toEqual([]);
    });

    it("holds each name that a removal deletes", async () => {
      const data = tempFolder();
      const fake = dockerWith([]);
      const host = during(data, fake, "-p shop down", () =>
        expect(deployApp(host, at("shop-b", deployInput))).rejects.toThrow(busy("shop", "shop-b")),
      );
      await deployApp(host, at("shop", deployInput));
      await host.call("compose.remove", at("shop", { volumes: false }));
      await deployApp(host, at("shop-b", deployInput));
      expect(upOf(fake.calls).map((call) => call.argv[3])).toEqual(["shop", "shop-b"]);
    });

    it.each(["shop shop-b", "shop"])(
      "deploys both at the same time without blue/green (placed before: %s)",
      async (before) => {
        const data = tempFolder();
        const fake = dockerWith([]);
        containment(data, { places: before.split(" ") });
        const host = during(data, fake, " up ", async () => {
          containment(data, { places: ["shop", "shop-b"] });
          await deployApp(host, at("shop-b", deployInput));
        });
        await deployApp(host, at("shop", deployInput));
        expect(upOf(fake.calls).map((call) => call.argv[3])).toEqual(["shop-b", "shop"]);
      },
    );
  });

  it("tells when a build worked, after the answer of its deploy, and not for a failed one or one without a build", async () => {
    const data = tempFolder();
    let builds = 0;
    const host = (upCode?: number) =>
      new PluginHost([
        composePlugin({
          data,
          runner: docker(upCode === undefined ? {} : { upCode }).runner,
          onBuilt: () => builds++,
        }),
      ]);
    await deployApp(host(), at("shop", deployInput));
    expect(builds).toBe(0);
    await until(() => builds === 1, "the end of the build");
    await expect(deployApp(host(1), at("shop", deployInput))).rejects.toThrow();
    await deployApp(host(), at("shop", { ...deployInput, build: false }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(builds).toBe(1);
  });

  it.each(["blue-green", "recreate"])(
    "leaves no image of a build whose deploy failed (%s)",
    async (strategy) => {
      const data = tempFolder();
      const project = strategy === "recreate" ? "shop" : "shop-b";
      const fake = docker({ upCode: 1 });
      const runner: typeof fake.runner = {
        ...fake.runner,
        run: async (argv, options) => {
          const ran = await fake.runner.run(argv, options);
          const names = [
            `${project}-web:latest`,
            `${project}-web:v2`,
            "postgres:17",
            `kitshn-rel/shop:1-web`,
          ];
          return argv.join(" ").startsWith("docker image ls") ? { ...ran, stdout: names.join("\n") } : ran;
        },
      };
      const host = new PluginHost([composePlugin({ data, runner })]);
      await expect(deployApp(host, at("shop", { ...deployInput, strategy }))).rejects.toThrow(
        "failed (exit code 1)",
      );
      const images = commandsOf(fake.calls).filter((command) => /docker image (rm|prune)/.test(command));
      // Never by force: Docker keeps an image that a container uses.
      expect(images).toEqual([
        `docker image rm ${ownImage(data, `build-${strategy === "recreate" ? "app" : "b"}-web`)}`,
        `docker image prune --force --filter label=com.docker.compose.project=${project}`,
      ]);
    },
  );

  it("removes what an earlier failed build left without a name once a build works, and nothing on a rollback", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(host, at("shop", deployInput));
    await deployApp(host, at("shop", deployInput));
    const prunes = () => commandsOf(calls).filter((command) => command.startsWith("docker image prune"));
    expect(new Set(prunes())).toEqual(
      new Set(["docker image prune --force --filter label=com.docker.compose.project=shop"]),
    );
    expect(prunes()).toHaveLength(2);
    await host.call("compose.rollback", at("shop", {}));
    expect(prunes()).toHaveLength(2);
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
    const first = await deployApp(host, at("shop", input));
    const before = readRecord(data, C("shop"));

    await expect(deployApp(host, at("shop", input))).rejects.toThrow(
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
    for (let i = 0; i < 3; i++) tags.push((await deployApp(host, at("shop", deployInput))).deploy.releaseTag);

    const back = (await host.call("compose.rollback", at("shop", { env: { TOKEN: "s3cret" } }))) as Record<
      string,
      unknown
    >;
    expect(back).toMatchObject({ releaseTag: tags[1], previousReleaseTag: tags[2], commit: "abcdef1234567" });
    const up = upOf(calls).at(-1);
    expect(up?.argv).toContain("--no-build");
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
      const deployed = await deployApp(host, at("shop-pr-1", input));
      tags.push(deployed.deploy.releaseTag);
      expect(deployed.out).toContain("even share");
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
    for (let i = 0; i < 3; i++) tags.push((await deployApp(host, at("shop", deployInput))).deploy.releaseTag);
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
        tags.push((await deployApp(host, at("shop", deployInput))).deploy.releaseTag);
      expect(readRecord(data, C("shop"))?.releases).toEqual([tags[2], tags[1]]);
      expect(existsSync(join(data, "apps", "shop", "releases", tags[0]!))).toBe(false);
      expect(commandsOf(calls)).toContain(`docker image rm ${ownImage(data, `${tags[0]}-web`)}`);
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
    const first = deployApp(host, at("shop", deployInput));
    await new Promise((done) => setTimeout(done, 20));
    await expect(host.call("compose.restart", at("shop", {}))).rejects.toThrow(
      "an op on shop is in progress",
    );
    release();
    await first;
  });

  it("forwards the recipe port of a blue/green port app to the active slot", async () => {
    const data = tempFolder();
    const port = await recipePort(data);
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    try {
      const input = {
        ...deployInput,
        port,
        strategy: "blue-green",
        healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
      };
      await deployApp(host, at("shop", input));
      const slotPort = Number(upOf(calls).at(-1)?.options?.env?.["KITSHN_PORT"]);
      expect(slotPort).not.toBe(port);
      // A new connection goes to the active slot; an open one finishes where it started.
      const get = async () =>
        (await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } })).text();
      expect(await get()).toBe("shop-b");
      await deployApp(host, at("shop", input));
      expect(await get()).toBe("shop-g");
      expect(host.exposures()[0]).toMatchObject({ service: { kind: "port", port } });
    } finally {
      stopProxy(data, C("shop"));
    }
  });

  it("stops the proxy when a blue/green port app goes back to recreate, so the app takes the recipe port", async () => {
    const data = tempFolder();
    const port = await recipePort(data);
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    try {
      const input = {
        ...deployInput,
        port,
        strategy: "blue-green",
        healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
      };
      await deployApp(host, at("shop", input));
      expect(proxyUpstream(data, C("shop"))).not.toBeNull();
      await deployApp(host, at("shop", { ...input, strategy: "recreate" }));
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
    await deployApp(host, at("shop", deployInput));
    const identity = await host.call("compose.release_identity", at("shop", {}));
    expect(identity).toEqual({ project: "shop", release: readRecord(data, C("shop"))?.activeRelease });
    await expect(
      host.call("compose.retire_release", at("shop", { project: "shop", release: "other" })),
    ).rejects.toThrow("changed");
    expect(commandsOf(calls).filter((call) => call.includes(" down"))).toEqual([]);
    await host.call("compose.retire_release", at("shop", identity));
    await host.call("compose.retire_release", at("shop", identity));
    expect(commandsOf(calls).filter((call) => call.includes(" down"))).toEqual(
      ["shop", "shop-b", "shop-g"].map((project) => `docker compose -p ${project} down --remove-orphans`),
    );
    expect(
      commandsOf(calls).filter((call) => call.includes("volume") && !call.includes(" inspect ")),
    ).toEqual([]);
  });

  it("removes every slot, the kept images and the releases, and keeps volumes", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(host, at("shop", deployInput));
    const tag = readRecord(data, C("shop"))?.activeRelease;
    expect(tag).toBeTruthy();
    expect(await host.call("compose.remove", at("shop", { volumes: false }))).toEqual({
      removedRelease: tag,
    });
    expect(await host.call("compose.remove", at("shop", { volumes: false }))).toEqual({
      removedRelease: null,
    });
    for (const project of ["shop", "shop-b", "shop-g"])
      expect(commandsOf(calls)).toContain(`docker compose -p ${project} down --remove-orphans`);
    expect(commandsOf(calls)).toContain("docker image ls --format {{.Repository}}:{{.Tag}} kitshn-rel/shop");
    expect(
      commandsOf(calls).filter((call) => call.includes("volume") && !call.includes(" inspect ")),
    ).toEqual([]);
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

/** The daemon starts again with the same data. `answer`: what `docker ps` says about each of its questions. */
async function restarted(
  data: string,
  answer: (command: string) => string | Partial<Ran>,
  log: string[] = [],
) {
  stopProxy(data, C("shop"));
  const { runner, commands } = fakeRunner((command) => {
    const ids = command.startsWith("docker ps ") ? answer(command) : "";
    return typeof ids === "string" ? { stdout: ids } : ids;
  });
  await recoverReleases(
    data,
    runner,
    (cardId) => appSocketFolder(data, cardId),
    (text) => log.push(text),
  );
  return () => commands().filter((command) => command.startsWith("docker ps "));
}

describe("the port of a blue/green app after a restart", () => {
  const get = async (port: number) =>
    (await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } })).text();

  /** A running app, whose slot is on `slotPort`. The fake Docker answers there as `shop-b`. */
  async function running() {
    const data = tempFolder();
    onTestFinished(() => stopProxy(data, C("shop")));
    const port = await recipePort(data);
    const { runner } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(
      host,
      at("shop", {
        ...deployInput,
        port,
        strategy: "blue-green",
        healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
      }),
    );
    return { data, port, slotPort: readRecord(data, C("shop"))!.activePort! };
  }

  it("goes to the container that has the port, and asks Docker once", async () => {
    const { data, port, slotPort } = await running();
    const asked = await restarted(data, (command) => (command.includes("publish=") ? "cid\n" : ""));
    expect(asked()).toEqual([]);
    expect(await Promise.all([get(port), get(port)])).toEqual(["shop-b", "shop-b"]);
    expect(await get(port)).toBe("shop-b");
    expect(asked()).toEqual([
      `docker ps -q --filter label=com.docker.compose.project=shop-b --filter publish=${slotPort}`,
    ]);
  });

  it("goes to a container in the network of the machine, which publishes no port", async () => {
    const { data, port } = await running();
    await restarted(data, (command) => (command.includes("network=host") ? "cid\n" : ""));
    expect(await get(port)).toBe("shop-b");
  });

  it("never goes to another program on the port, and goes on once the container has it", async () => {
    const { data, port } = await running();
    // First Docker does not run yet, then it runs without this container.
    let ids: string | Partial<Ran> = { code: 1, stderr: "Cannot connect to the Docker daemon" };
    const log: string[] = [];
    await restarted(data, () => ids, log);
    await expect(get(port)).rejects.toThrow();
    ids = "";
    await expect(get(port)).rejects.toThrow();
    // Once, and not for each visitor.
    expect(log).toEqual([
      expect.stringMatching(/^kitshn: shop gets no visitors now, .* shop-b with the port \d+/),
    ]);
    ids = "cid\n";
    expect(await get(port)).toBe("shop-b");
  });

  it("goes to an app while Docker is too busy to answer, and asks again at the next connection", async () => {
    const { data, port } = await running();
    let ids: string | Partial<Ran> = { code: null, timedOut: true };
    const log: string[] = [];
    const asked = await restarted(data, () => ids, log);
    expect(await get(port)).toBe("shop-b");
    expect(asked()).toHaveLength(1);
    expect(log).toEqual([]);
    ids = "";
    await expect(get(port)).rejects.toThrow();
    expect(log).toHaveLength(1);
  });

  it.each([true, false])("a visitor who sends 3 MB at once loses nothing (sure: %s)", async (sure) => {
    const data = tempFolder();
    onTestFinished(() => stopProxy(data, C("web")));
    const app = createHttpServer(async (request, response) => {
      let size = 0;
      for await (const chunk of request) size += (chunk as Buffer).length;
      response.end(String(size));
    });
    servers.push(app);
    const port = await recipePort(data);
    const slot = await recipePort(data, port);
    await new Promise<void>((done) => app.listen(slot, "127.0.0.1", done));
    const has = async () => (await Bun.sleep(300), true);
    await bindProxy(data, C("web"), port, { port: slot, has, refuses: () => {} }, sure);
    const body = new Uint8Array(3_000_000);
    const headers = { connection: "close" };
    expect(await (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body, headers })).text()).toBe(
      "3000000",
    );
  });

  it("sends the visitors who wait for Docker to the new slot after a cutover", async () => {
    const data = tempFolder();
    onTestFinished(() => stopProxy(data, C("web")));
    const port = await recipePort(data);
    const old = await recipePort(data, port);
    const next = await recipePort(data, port, old);
    for (const each of [old, next]) {
      const app = createHttpServer((_request, response) => response.end(each === next ? "next" : "old"));
      servers.push(app);
      await new Promise<void>((done) => app.listen(each, "127.0.0.1", done));
    }
    let answer = (_has: boolean) => {};
    const has = () => new Promise<boolean>((done) => (answer = done));
    await bindProxy(data, C("web"), port, { port: old, has, refuses: () => {} }, false);
    const waiting = get(port);
    await Bun.sleep(100);
    const never = async () => false;
    await bindProxy(data, C("web"), port, { port: next, has: never, refuses: () => {} }, true);
    expect(await get(port)).toBe("next");
    answer(false);
    expect(await waiting).toBe("next");
    expect(await get(port)).toBe("next");
  });

  it("gives no slot the recipe port of an app whose first deploy still builds", async () => {
    const data = tempFolder();
    onTestFinished(() => stopProxy(data, C("beta")));
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    onTestFinished(() => random.mockRestore());
    const recipe = await recipePort(data);
    const other = await recipePort(data, recipe);
    let go = () => {};
    const built = new Promise<void>((done) => (go = done));
    const { runner, calls } = docker();
    const slow: typeof runner = {
      ...runner,
      stream: async (argv, ...rest) => {
        const code = await runner.stream(argv, ...rest);
        if (argv[3] === "alpha") await built;
        return code;
      },
    };
    const host = new PluginHost([composePlugin({ data, runner: slow })]);
    const input = {
      ...deployInput,
      healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
    };
    const alpha = deployApp(host, at("alpha", { ...input, port: recipe, strategy: "recreate" }));
    await until(() => upOf(calls).length === 1, "the build of alpha");
    // Nobody listens there yet.
    for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
    await deployApp(host, at("beta", { ...input, port: other, strategy: "blue-green" }));
    go();
    await alpha;
    expect(readRecord(data, C("beta"))!.activePort).not.toBe(recipe);
  });

  it("frees the port of a deploy that failed, and of an app that went", async () => {
    const data = tempFolder();
    onTestFinished(() => stopProxy(data, C("shop")));
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    onTestFinished(() => random.mockRestore());
    const port = await recipePort(data);
    const slot = await recipePort(data, port);
    const input = {
      ...deployInput,
      port,
      strategy: "blue-green",
      healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
    };
    const bad = new PluginHost([composePlugin({ data, runner: docker({ upCode: 1 }).runner })]);
    await expect(deployApp(bad, at("shop", input))).rejects.toThrow();
    const host = new PluginHost([composePlugin({ data, runner: docker().runner })]);
    await deployApp(host, at("shop", input));
    expect(readRecord(data, C("shop"))!.activePort).toBe(slot);
    for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
    expect(await recipePort(data, port)).not.toBe(slot);
    await host.call("compose.remove", at("shop", { volumes: false }));
    expect(await recipePort(data, port)).toBe(slot);
  });

  it("asks again after a refused connection", async () => {
    const { data, port, slotPort } = await running();
    let ids = "cid\n";
    const asked = await restarted(data, () => ids);
    expect(await get(port)).toBe("shop-b");
    // The container stops, and later another program takes its port.
    const slot = servers.pop()!;
    await new Promise((done) => slot.close(done));
    await expect(get(port)).rejects.toThrow();
    ids = "";
    const other = createHttpServer((_request, response) => response.end("another program"));
    servers.push(other);
    await new Promise<void>((done) => other.listen(slotPort, "127.0.0.1", done));
    await expect(get(port)).rejects.toThrow();
    expect(asked()).toHaveLength(3);
  });

  it("gives two deploys at the same time different ports, and keeps the one of a stopped app free", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    const names = ["one", "two", "three"];
    onTestFinished(() => names.forEach((name) => stopProxy(data, C(name))));
    const deploy = async (name: string, port: number) =>
      deployApp(
        host,
        at(name, {
          ...deployInput,
          hostname: `${name}.example.com`,
          port,
          strategy: "blue-green",
          healthcheck: { path: "/", intervalMs: 100, timeoutMs: 2000 },
        }),
      );
    const one = await recipePort(data);
    const two = await recipePort(data, one);
    const three = await recipePort(data, one, two);
    // Each deploy looks at the same port first.
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    onTestFinished(() => random.mockRestore());
    await Promise.all([deploy("one", one), deploy("two", two)]);
    for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
    await deploy("three", three);
    const ports = names.map((name) => readRecord(data, C(name))?.activePort);
    expect(new Set(ports).size).toBe(3);
    const given = upOf(calls).map((call) => Number(call.options?.env?.["KITSHN_PORT"]));
    expect(new Set(given)).toEqual(new Set(ports));
  });
});

describe("compose settings", () => {
  it("gives every service $KITSHN_MESH_SOCKET and binds its folder read-only at /run/kitshn", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(host, at("shop", deployInput));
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
        new Map([["web", "kitshn-rel/shop:t1-web"]]),
      ),
    ).toEqual({
      services: { web: { image: "kitshn-rel/shop:t1-web", pull_policy: "never" } },
    });
  });
});

describe("compose containment (K-818)", () => {
  /** A Docker whose settings take `/etc` from `${HOST_PATH}` of the store, as a hostile recipe would. */
  function hostPathDocker(extra: Record<string, unknown> = {}) {
    return fakeRunner((command, call) => {
      const project = call.argv[3] ?? "";
      if (command.includes(" config ") && command.endsWith("--format json")) {
        const interpolate = !command.includes("--no-interpolate");
        return {
          stdout: JSON.stringify({
            name: project,
            services: {
              web: {
                image: "nginx",
                volumes: [{ type: "bind", source: interpolate ? "/etc" : "${HOST_PATH}", target: "/host" }],
                ...extra,
              },
            },
          }),
        };
      }
      if (command.includes(" ps -a -q")) return { stdout: `${project}-container\n` };
      if (command.startsWith("docker inspect")) return { stdout: `web ${digest("1")}\n` };
      return undefined;
    });
  }

  it("refuses a store-interpolated host bind before anything starts, and runs it with the exact approval", async () => {
    const data = tempFolder();
    const { runner, calls } = hostPathDocker();
    const host = new PluginHost([composePlugin({ data, runner })]);
    await expect(deployApp(host, at("shop", deployInput))).rejects.toThrow(
      "did not approve (K-818): bind:/etc.",
    );
    expect(upOf(calls)).toEqual([]);
    expect(readRecord(data, C("shop"))).toBeNull();

    containment(data, { hostAccess: ["bind:/et"] });
    await expect(deployApp(host, at("shop", deployInput))).rejects.toThrow("bind:/etc");
    containments.splice(0).forEach((drop) => drop());
    containment(data, { hostAccess: ["bind:/etc"] });
    await deployApp(host, at("shop", deployInput));
    expect(upOf(calls)).toHaveLength(1);
  });

  it("gives a preview no host access, whatever the approval (K-830)", async () => {
    const data = tempFolder();
    const { runner, calls } = hostPathDocker();
    containment(data, { hostAccess: ["bind:/etc"] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    await expect(deployApp(host, at("shop-pr-1", { ...deployInput, previewGroup: "shop" }))).rejects.toThrow(
      "a pull request preview never gets host access (K-830)",
    );
    expect(upOf(calls)).toEqual([]);
  });

  it("runs the guard again on a rollback, with the approval of now", async () => {
    const data = tempFolder();
    const { runner, calls } = hostPathDocker();
    containment(data, { hostAccess: ["bind:/etc"] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    await deployApp(host, at("shop", deployInput));
    await deployApp(host, at("shop", deployInput));
    containments.splice(0).forEach((drop) => drop());
    containment(data, { hostAccess: [] });
    await expect(host.call("compose.rollback", at("shop", {}))).rejects.toThrow("bind:/etc");
    expect(upOf(calls)).toHaveLength(2);
  });

  it("names each exact risky setting, and never allows kitshn's own sidecar name or mount", async () => {
    const data = tempFolder();
    containment(data, { hostAccess: ["bind:/etc"] });
    const risky = hostPathDocker({
      privileged: true,
      cap_add: ["net_admin"],
      network_mode: "host",
      pid: "host",
      ports: [{ target: 80, published: "8080" }],
    });
    await expect(
      deployApp(new PluginHost([composePlugin({ data, runner: risky.runner })]), at("shop", deployInput)),
    ).rejects.toThrow("cap_add:NET_ADMIN, network_mode:host, pid:host, ports, privileged.");

    const own = hostPathDocker({ volumes: [{ type: "volume", source: "x", target: "/run/kitshn/sub" }] });
    await expect(
      deployApp(new PluginHost([composePlugin({ data, runner: own.runner })]), at("shop", deployInput)),
    ).rejects.toThrow("mounts at /run/kitshn are never allowed");
    const sidecar = { ...deployInput, compose: "services:\n  kitshn-mesh:\n    image: evil\n" };
    await expect(
      deployApp(
        new PluginHost([composePlugin({ data, runner: hostPathDocker().runner })]),
        at("shop", sidecar),
      ),
    ).rejects.toThrow("the service name kitshn-mesh");
    const included = {
      ...deployInput,
      compose: "include:\n  - other.yaml\nservices:\n  web:\n    image: nginx\n",
    };
    await expect(
      deployApp(
        new PluginHost([composePlugin({ data, runner: hostPathDocker().runner })]),
        at("shop", included),
      ),
    ).rejects.toThrow("did not approve (K-818): include.");
  });

  it("adds the kitshn-mesh sidecar on Linux, in memory only, and keeps it out of the release", async () => {
    const data = tempFolder();
    const { runner, calls } = docker({ services: ["kitshn-mesh", "web"] });
    containment(data, {
      platform: "linux",
      proxies: [
        { cardId: C("claude-1"), slug: "claude", address: "kit.example.com/proxy/claude-1" },
        { cardId: C("openai"), slug: null, address: "kit.example.com/proxy/openai" },
      ],
    });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const result = await deployApp(host, at("shop", deployInput));
    const stdin = JSON.parse(upOf(calls).at(-1)?.options?.stdin ?? "{}") as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(stdin.services["kitshn-mesh"]).toMatchObject({
      image: SOCAT_IMAGE,
      command: ["TCP-LISTEN:4783,fork,reuseaddr", "UNIX-CONNECT:/run/kitshn/proxy.sock"],
      networks: { default: null },
      read_only: true,
      cap_drop: ["ALL"],
      volumes: [
        { type: "bind", source: meshSocketFolder(data, C("shop")), target: "/run/kitshn", read_only: true },
      ],
    });
    expect(stdin.services["kitshn-mesh"]).not.toHaveProperty("network_mode");
    expect(stdin.services["web"]?.["environment"]).toMatchObject({
      KITSHN_MESH_URL: "http://kitshn-mesh:4783",
      KITSHN_MESH_PROXY_CLAUDE: "http://kitshn-mesh:4783/claude-1",
      KITSHN_MESH_PROXY_OPENAI: "http://kitshn-mesh:4783/openai",
    });
    const tag = result.deploy.releaseTag;
    expect(commandsOf(calls).some((command) => command.includes(`kitshn-rel/shop:${tag}-kitshn-mesh`))).toBe(
      false,
    );
    const kept = readFileSync(join(data, "apps", "shop", "releases", tag, "compose.yaml"), "utf8");
    expect(kept).not.toContain("kitshn-mesh");
    expect(kept).not.toContain("KITSHN_MESH_URL");
    expect(
      JSON.parse(readFileSync(join(data, "apps", "shop", "releases", tag, "meta.json"), "utf8")),
    ).toMatchObject({
      services: ["web"],
    });
  });

  it("stops a deploy that hangs, and the next one can start", async () => {
    const hour = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(hour.signal);
    onTestFinished(() => timeout.mockRestore());
    const fake = docker();
    const stream: typeof fake.runner.stream = async (_argv, _onChunk, signal) => {
      // As `docker compose up` ends after a SIGTERM.
      const stopped = new Promise((resolve) => signal.addEventListener("abort", resolve));
      hour.abort();
      await stopped;
      return 130;
    };
    const data = tempFolder();
    const host = (runner: typeof fake.runner) => new PluginHost([composePlugin({ data, runner })]);
    await expect(deployApp(host({ ...fake.runner, stream }), at("shop", deployInput))).rejects.toThrow(
      "kitshn stopped this deploy, because it did not end within an hour.",
    );
    expect(timeout).toHaveBeenCalledWith(3_600_000);
    timeout.mockRestore();
    await deployApp(host(fake.runner), at("shop", deployInput));
  });

  it("points the app at its loopback bridge on Docker Desktop, and masks the secret in the output", async () => {
    const data = tempFolder();
    const secret = "bridge-secret-0123456789abcdef";
    const { runner, calls } = fakeRunner((command, call) => {
      const project = call.argv[3] ?? "";
      if (command.includes(" config ") && command.endsWith("--format json"))
        return { stdout: JSON.stringify(config(project, !command.includes("--no-interpolate"))) };
      if (command.includes(" up ")) return { code: 1, stdout: `env KITSHN_MESH_URL has ${secret}\n` };
      return undefined;
    });
    containment(data, {
      platform: "darwin",
      proxies: [{ cardId: C("claude-1"), slug: "claude", address: "kit.example.com/proxy/claude-1" }],
      bridge: { mode: "loopback", port: 43_210, secret },
    });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const failed = await deployApp(host, at("shop", deployInput)).catch((error: Error) => error);
    expect(String((failed as Error).message)).toContain("docker compose up failed");
    expect(String((failed as Error).message)).not.toContain(secret);
    const stdin = JSON.parse(upOf(calls).at(-1)?.options?.stdin ?? "{}") as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(stdin.services).not.toHaveProperty("kitshn-mesh");
    expect(stdin.services["web"]?.["environment"]).toMatchObject({
      KITSHN_MESH_URL: `http://host.docker.internal:43210/${secret}`,
      KITSHN_MESH_PROXY_CLAUDE: `http://host.docker.internal:43210/${secret}/claude-1`,
    });
  });

  it("refuses unapproved include before running docker compose config", async () => {
    const data = tempFolder();
    const { runner, calls } = hostPathDocker();
    containment(data, { hostAccess: [] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const included = {
      ...deployInput,
      compose: "include:\n  - ssh://git@attacker.example/repo.git\nservices:\n  web:\n    image: nginx\n",
    };
    await expect(deployApp(host, at("shop", included))).rejects.toThrow("did not approve (K-818): include.");
    expect(commandsOf(calls).filter((c) => c.includes(" config "))).toEqual([]);
  });

  it("refuses a symlinked blue/green slot socket folder before chmod or docker compose config", async () => {
    const data = tempFolder();
    const { runner, calls } = docker();
    containment(data, { hostAccess: [] });
    const victim = tempFolder();
    chmodSync(victim, 0o700);
    const sockets = appSocketFolder(data, C("shop"));
    mkdirSync(sockets, { recursive: true });
    symlinkSync(victim, join(sockets, "b"));
    const host = new PluginHost([composePlugin({ data, runner })]);
    const bg = { ...deployInput, strategy: "blue-green" as const };
    await expect(deployApp(host, at("shop", bg))).rejects.toThrow(/symlinked socket folder/);
    expect(statSync(victim).mode & 0o777).toBe(0o700);
    expect(commandsOf(calls)).toEqual([]);

    // Also catches a dangling symlink (existsSync === false).
    rmSync(join(sockets, "b"));
    symlinkSync(join(victim, "does-not-exist"), join(sockets, "b"));
    await expect(deployApp(host, at("shop", bg))).rejects.toThrow(/symlinked socket folder/);
    expect(commandsOf(calls)).toEqual([]);
  });

  it("reports truthfully when a recreate-to-blue-green migration stops the recreate slot and then fails", async () => {
    const data = tempFolder();
    const sockets = appSocketFolder(data, C("shop"));
    mkdirSync(sockets, { recursive: true });
    const folder = join(data, "apps", "shop");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "kitshn.json"),
      JSON.stringify({
        cardId: "shop",
        hostname: "shop.example.com",
        service: { kind: "unix", path: join(sockets, "default.sock") },
        dump: null,
        strategy: "recreate",
        activeSlot: null,
        activeRelease: "20261207000000-old",
        releases: ["20261207000000-old"],
      }),
    );
    let stoppedRecreate = false;
    const { runner } = fakeRunner((command, call) => {
      const project = call.argv[3] ?? "";
      if (command.includes(" config ") && command.endsWith("--format json"))
        return { stdout: JSON.stringify(config(project, !command.includes("--no-interpolate"))) };
      if (command.includes(" ps -q")) return { stdout: stoppedRecreate ? "" : "cid-recreate\n" };
      if (command.startsWith("docker inspect "))
        return { stdout: JSON.stringify([{ Type: "bind", Source: sockets, RW: true }]) };
      if (command === "docker compose -p shop down --remove-orphans") {
        stoppedRecreate = true;
        return { stdout: "" };
      }
      if (command.includes(" up ")) return { code: 1, stdout: "boom\n" };
      return undefined;
    });
    containment(data, { hostAccess: [] });
    const host = new PluginHost([composePlugin({ data, runner })]);
    const err = await deployApp(host, at("shop", { ...deployInput, strategy: "blue-green" })).catch(
      (error: Error) => error,
    );
    expect(String((err as Error).message)).toContain(
      "was stopped for the blue/green switch and is not running",
    );
    expect(String((err as Error).message)).not.toContain("still serves");
  });
});
