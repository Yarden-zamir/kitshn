// The other tests of Compose apps have a fake Docker, which answers what we believe that Docker does. These have a real
// one, on the Linux of GitHub, whose user is not root, as on a machine. They run where `KITSHN_REAL_DOCKER` is set.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { appSocketFolder } from "./apphost.ts";
import { HELPER_IMAGE, markerIssues } from "./backup.ts";
import { BuildCacheKeeper } from "./build-cache.ts";
import { PluginHost } from "./plugin.ts";
import { composePlugin } from "./plugins/compose.ts";
import { activeProjectOf, readRecord, recoverReleases, stopProxy } from "./plugins/compose-release.ts";
import { bunRunner, must } from "./run.ts";
import { C, deployApp, owner, recipePort, tempFolder } from "./testkit.ts";

const IMAGE = "kitshn-test:busybox";
const FOLDERS = ["data", "state", "named"];
const sh = (script: string) => must(bunRunner, script, ["sh", "-c", script]);
/** The IDs of everything that Docker has now. */
const everything = () =>
  Promise.all(["ps -a", "volume ls", "network ls", "image ls"].map((kind) => sh(`docker ${kind} -q`)));

describe.skipIf(!process.env["KITSHN_REAL_DOCKER"])("a Compose app on a real Docker", () => {
  // The app is an image of one static program, which needs no registry. The image that removes files of root does.
  beforeAll(async () => {
    await sh(`tar -C "$(dirname "$(command -v busybox)")" -ch busybox | docker import - ${IMAGE}`);
    await sh(`for wait in 0 2 5 10; do sleep $wait; docker pull -q ${HELPER_IMAGE} && exit; done; exit 1`);
  }, 60_000);

  /** An app of these files. `version` is in its image. */
  const appOf = (name: string, compose: string, files: (version: string) => Record<string, string>) => {
    const data = tempFolder();
    const host = new PluginHost([composePlugin({ data, runner: bunRunner })]);
    const at = (input: unknown) => ({ cardId: C(name), caller: owner, input });
    onTestFinished(async () => void (await host.call("compose.remove", at({ volumes: true }))));
    const inWeb = async (command: string) => {
      const labels = ["project", "service"].map(
        (key) => `--filter label=com.docker.compose.${key}=${key === "project" ? name : "web"}`,
      );
      return sh(`docker exec "$(docker ps -q ${labels.join(" ")})" /busybox ${command}`);
    };
    return {
      inWeb,
      rollback: () => host.call("compose.rollback", at({ env: {} })),
      deploy: (version: string) =>
        deployApp(
          host,
          at({
            compose,
            files: files(version),
            env: {},
            build: true,
            hostname: `${name}.example.com`,
            port: null,
            dump: null,
            strategy: "recreate",
          }),
        ),
    };
  };

  it("deploys an image that another computer built with Compose again, and rolls back to it (K-824)", async () => {
    // As it comes from a registry: with the label of an app that is not here.
    const image = "kitshn-test-elsewhere:1";
    await sh(
      `printf 'FROM ${IMAGE}\\nLABEL com.docker.compose.project=acme\\n' | docker build -t ${image} -`,
    );
    onTestFinished(async () => void (await sh(`docker image rm -f ${image}`)));
    const service = `{ image: "${image}", pull_policy: never, init: true, command: [/busybox, sleep, "600"] }`;
    const app = appOf("kitshn-test-pulled", `services: { web: ${service} }`, () => ({}));
    await app.deploy("one");
    await app.deploy("two");
    await app.rollback();
    expect(await app.inWeb("echo up")).toBe("up\n");
  }, 120_000);

  it("builds a service on the image of another one of the same file, each time on the newest (K-825)", async () => {
    const run = `init: true, command: [/busybox, sleep, "600"]`;
    const app = appOf(
      "kitshn-test-based",
      `services: { web: { build: ., ${run} }, common: { build: ./base, image: kitshn-test-common, ${run} } }`,
      (version) => ({
        "base/version": version,
        "base/Dockerfile": `FROM ${IMAGE}\nCOPY version /version\n`,
        Dockerfile: "FROM kitshn-test-common\n",
      }),
    );
    for (const version of ["one", "two"]) {
      await app.deploy(version);
      expect(await app.inWeb("cat /version")).toBe(version);
    }
    await app.rollback();
    expect(await app.inWeb("cat /version")).toBe("one");
  }, 120_000);

  it("builds and starts nothing from the image of another app (K-824, K-825)", async () => {
    const data = tempFolder();
    const host = new PluginHost([composePlugin({ data, runner: bunRunner })]);
    const deploy = async (name: string, service: string, from = IMAGE) => {
      const at = (input: unknown) => ({ cardId: C(name), caller: owner, input });
      onTestFinished(
        async () => void (await host.call("compose.remove", at({ volumes: true })).catch(() => {})),
      );
      return deployApp(
        host,
        at({
          compose: `services: { web: { ${service}, init: true, command: [/busybox, sleep, "600"] } }`,
          files: { Dockerfile: `FROM ${from}\n` },
          env: {},
          build: true,
          hostname: `${name}.example.com`,
          port: null,
          dump: null,
          strategy: "recreate",
        }),
      );
    };
    await deploy("kitshn-test-maker", "build: .");
    // The name that Compose gives a build is not on the machine, so each of these asks the registry, which has none.
    expect(await sh("docker image ls --format '{{.Repository}}'")).not.toContain("kitshn-test-maker-web");
    await expect(deploy("kitshn-test-other", "image: kitshn-test-maker-web")).rejects.toThrow();
    await expect(deploy("kitshn-test-from", "build: .", "kitshn-test-maker-web")).rejects.toThrow();
    // An image of before still has that name. Docker says whose it is.
    const made = (await sh("docker image ls -q kitshn-rel/kitshn-test-maker")).trim().split("\n")[0]!;
    await sh(`docker tag ${made} kitshn-test-maker-web`);
    onTestFinished(async () => void (await sh("docker image rm kitshn-test-maker-web").catch(() => {})));
    await expect(deploy("kitshn-test-old", "image: kitshn-test-maker-web")).rejects.toThrow(
      "image:kitshn-test-maker-web",
    );
  }, 120_000);

  it("removes build cache until the size fits that the card says, and nothing that an image uses", async () => {
    // 63 MB each. Much more would keep the disk busy, and the tests that run beside this one wait for it.
    // Docker before 29.10 can look at a layer during its build and then takes it for its parent for good
    // (moby/buildkit#7352). So these stand on no image and share no layer, and one such look changes nothing here.
    const names = ["one", "two", "three"].map((name) => `kitshn-test-cache:${name}`);
    for (const name of names) {
      const folder = tempFolder();
      writeFileSync(join(folder, "name"), name);
      writeFileSync(
        join(folder, "Dockerfile"),
        'FROM scratch\nCOPY busybox name /\nRUN ["/busybox", "dd", "if=/dev/zero", "of=/zeros", "bs=1M", "count=60"]\n',
      );
      await sh(`cp "$(command -v busybox)" ${folder}/busybox && docker build -q -t ${name} ${folder}`);
    }
    // Less than a card can say, on the same way to Docker.
    const GB = 0.1;
    const clean = async (set: number | null) => {
      const keeper = new BuildCacheKeeper({
        data: tempFolder(),
        // The clean-up belongs to Docker itself, whatever builder somebody chose.
        runner: {
          ...bunRunner,
          stream: (argv, onChunk, signal) =>
            bunRunner.stream(argv, onChunk, signal, { env: { BUILDX_BUILDER: "kitshn-test-none" } }),
        },
        log: () => {},
        set: () => set,
        onChanged: () => {},
      });
      await keeper.clean();
      return keeper.report();
    };
    // The Docker of the runner is one of the whole computer.
    expect(await clean(null)).toEqual({ docker: "shared" });
    expect((await clean(GB))!.last!.freed).toBeLessThan(60_000_000);
    await sh(`docker image rm ${names.join(" ")}`);
    const report = await clean(GB);
    expect(report).toEqual({ docker: "shared", last: { at: expect.any(Number), freed: expect.any(Number) } });
    // Two went, and the third fits.
    expect(report!.last!.freed).toBeGreaterThan(120_000_000);
    expect(report!.last!.freed).toBeLessThan(180_000_000);
    expect((await clean(GB))!.last!.freed).toBe(0);
  }, 120_000);

  it("a paused app that a lost marker of a backup leaves is found and woken as Health says", async () => {
    const data = tempFolder();
    const plugin = composePlugin({ data, runner: bunRunner });
    const host = new PluginHost([plugin]);
    const cardId = C("kitshn-test-paused");
    const at = (input: unknown) => ({ cardId, caller: owner, input });
    onTestFinished(async () => void (await host.call("compose.remove", at({ volumes: true }))));
    await deployApp(
      host,
      at({
        compose: `services: { web: { image: "${IMAGE}", init: true, command: [/busybox, sleep, "600"] } }`,
        files: {},
        env: {},
        build: false,
        hostname: "app.example.com",
        port: null,
        dump: null,
        strategy: "recreate",
      }),
    );
    const hook = await plugin.backup!(cardId);
    await must(bunRunner, "the pause", hook!.quiesce!);
    mkdirSync(join(data, "quiesced"));
    writeFileSync(join(data, "quiesced", "a.json"), "");
    const [find, wake] = ["docker ps --filter status=paused", "docker unpause"] as const;
    for (const command of [find, wake]) expect(markerIssues(data)[0]!.detail).toContain(command);
    const own = `--filter label=com.docker.compose.project=${activeProjectOf(data, cardId)}`;
    const paused = async () => (await sh(`${find} -q ${own}`)).trim();
    const container = await paused();
    expect(container).not.toBe("");
    await sh(`${wake} ${container}`);
    expect(await paused()).toBe("");
    expect((await sh(`docker ps -q --filter status=running ${own}`)).trim()).toBe(container);
  }, 60_000);

  it.each([
    { strategy: "recreate", build: true },
    { strategy: "recreate", build: false },
    { strategy: "blue-green", build: true },
    { strategy: "blue-green", build: false },
  ])(
    "keeps its data over deploys and a rollback, and leaves nothing behind ($strategy, build: $build)",
    async ({ strategy, build }) => {
      const before = await everything();
      const data = tempFolder();
      const host = new PluginHost([composePlugin({ data, runner: bunRunner })]);
      const cardId = C(`kitshn-test-${strategy}-${build ? "build" : "image"}`);
      const port = await recipePort(data);
      const at = (input: unknown) => ({ cardId, caller: owner, input });
      // Also after a failure, and before the folder goes: only kitshn can remove the files of root in it.
      const remove = () => host.call("compose.remove", at({ volumes: true }));
      onTestFinished(async () => void (await remove()));
      // A volume without a name. A blue/green deploy leaves the one of the slot before, because it can hold data.
      const nameless = strategy === "recreate" ? ", /nameless" : "";

      /** Each start of the app writes its release into each of its folders, as root. Then it serves all of them. */
      const deploy = (release: string) =>
        deployApp(
          host,
          at({
            compose: `
services:
  web:
    ${build ? "build: ." : `image: ${IMAGE}`}
    init: true
    command: [/busybox, sh, -c, "for each in ${FOLDERS.join(" ")}; do /busybox mkdir -p /$$each/deep; echo ${release} >> /$$each/deep/log; done; exec /busybox httpd -f -p 80 -h /"]
    ports: ["127.0.0.1:\${KITSHN_PORT}:80"]
    volumes: [./data:/data, ./state:/state, named:/named${nameless}${build ? ", ./config:/config:ro" : ""}]
volumes: { named: {} }
`,
            files: build ? { Dockerfile: `FROM ${IMAGE}\n`, "config/release": release } : {},
            env: {},
            build,
            hostname: "app.example.com",
            port,
            dump: null,
            strategy,
          }),
        );
      const read = async (path: string): Promise<string> => {
        for (const end = Date.now() + 10_000; ; await Bun.sleep(50))
          try {
            const answer = await fetch(`http://127.0.0.1:${port}/${path}`);
            if (answer.ok) return await answer.text();
            throw new Error(`${path}: ${answer.status}`);
          } catch (error) {
            if (Date.now() > end) throw error;
          }
      };
      const expectReleases = async (...releases: string[]) => {
        for (const folder of FOLDERS)
          expect(await read(`${folder}/deep/log`)).toBe(releases.map((each) => `${each}\n`).join(""));
        if (build) expect(await read("config/release")).toBe(releases.at(-1)!);
      };

      await deploy("one");
      await expectReleases("one");
      await deploy("two");
      await expectReleases("one", "two");
      await host.call("compose.rollback", at({ env: {} }));
      await expectReleases("one", "two", "one");
      await deploy("three");
      await expectReleases("one", "two", "one", "three");

      if (strategy === "blue-green") {
        /** The daemon starts again: it asks this Docker whether the container has the port. */
        const restart = async () => {
          stopProxy(data, cardId);
          const log: string[] = [];
          await recoverReleases(
            data,
            bunRunner,
            (id) => appSocketFolder(data, id),
            (text) => log.push(text),
          );
          expect(log).toEqual([]);
        };
        await restart();
        await expectReleases("one", "two", "one", "three");
        // The machine starts again, and another program is faster than the container.
        const label = `label=com.docker.compose.project=${activeProjectOf(data, cardId)}`;
        const container = (await sh(`docker ps -q --filter ${label}`)).trim();
        await sh(`docker stop ${container}`);
        const other = createServer((_request, response) => response.end("another program"));
        const slotPort = readRecord(data, cardId)!.activePort!;
        await new Promise<void>((done) => other.listen(slotPort, "127.0.0.1", done));
        await restart();
        await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
        await new Promise((done) => other.close(done));
        await sh(`docker start ${container}`);
        await expectReleases("one", "two", "one", "three", "three");
      }

      // Also what the other slot of a blue/green app made.
      await remove();
      expect(existsSync(join(data, "apps", cardId))).toBe(false);
      expect(await everything()).toEqual(before);
    },
    60_000,
  );
});
