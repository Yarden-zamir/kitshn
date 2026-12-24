// The apps of `service()` over an update (kept.ts): the daemon changes its version in the same process, and an app
// goes on. Here a small daemon has only the service plugin. update-traffic.test.ts runs the release binary.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ServiceStatus } from "./plugins/service.ts";
import { tempFolder, until } from "./testkit.ts";

const SECRET = "sesame-open-wide";
const alive = (pid: number) => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
const runs = (pid: number) => /^[^Z\s]/.test(alive(pid).stdout.trim());

/**
 * `body` runs in each version, with `version`, the plugin host and `next(version)`, which is the update. The file stands
 * for the program that knows KITSHN_PARCEL.
 */
function daemon(body: string, data = tempFolder()) {
  const file = join(data, "daemon.ts");
  const from = (name: string) => JSON.stringify(join(import.meta.dirname, name));
  writeFileSync(
    file,
    `import { existsSync, fstatSync, readFileSync, readSync } from "node:fs";
    import { adopt, leave, replace, stopForGood } from ${from("../kept.ts")};
    import { PluginHost } from ${from("plugin.ts")};
    import { servicePlugin } from ${from("plugins/service.ts")};
    const bun = process.execPath;
    process.execPath = import.meta.path;
    const version = Number(process.argv[2] ?? 1);
    const data = ${JSON.stringify(data)};
    const say = (word, value) => console.log(version + " " + word + " " + JSON.stringify(value));
    const parcel = Number(process.env.KITSHN_PARCEL?.split(":")[0]);
    if (version > 1) {
      const bytes = Buffer.alloc(fstatSync(parcel).size);
      readSync(parcel, bytes, 0, bytes.length, 0);
      say("readable", bytes.includes("${SECRET}") || bytes.includes("listeners"));
    }
    adopt();
    const make = () => {
      const plugin = servicePlugin({ data, backoff: () => 300, baseEnv: { PATH: process.env.PATH } });
      const host = new PluginHost([plugin]);
      const call = (op, input = {}) => host.call("service." + op, { cardId: "bot", caller: { leafId: "owner", verifier: "person", externalId: "o" }, input });
      const status = async () => (await call("status")).status;
      const next = async (to = version + 1) => {
        await leave();
        await plugin.stopAll();
        replace(bun, [import.meta.path, String(to)]);
      };
      return { plugin, call, status, next };
    };
    ${body}
    setInterval(() => {}, 1000);`,
  );
  const child = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "inherit" });
  onTestFinished(() => {
    const { stdout } = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
    for (const line of stdout.split("\n")) {
      const [pid, parent] = line.trim().split(/\s+/).map(Number);
      try {
        if (parent === child.pid) process.kill(pid!, "SIGKILL");
      } catch {
        // It ended by itself just now.
      }
    }
    child.kill("SIGKILL");
  });
  let text = "";
  void (async () => {
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) text += part;
  })();
  const said = async <T>(word: string): Promise<T> => {
    const line = () => text.split("\n").find((each) => each.startsWith(`${word} `));
    await until(() => line() !== undefined, `${word} in ${text}`, 10_000);
    return JSON.parse(line()!.slice(word.length + 1)) as T;
  };
  const log = () => readFileSync(join(data, "apps", "bot", "logs", "service.masked.log"), "utf8");
  return { said, log, child, data };
}
const script = (text: string) => JSON.stringify(["sh", "-c", text]);

describe.skipIf(process.platform === "win32")("an app over an update", () => {
  it("goes on in its process, loses no line and shows no secret, also one that the switch cuts in half", async () => {
    const [half, rest] = [SECRET.slice(0, 7), SECRET.slice(7)];
    // It writes a half just before each switch, and the other half in the next version.
    const loop = `i=0; while :; do i=$((i+1)); echo "line $i"; printf '%s' "$HALF"; sleep 0.03; echo "$REST"; done`;
    const { said, log } = daemon(`
      const { call, status, next } = make();
      if (version === 1) await call("apply", {
        command: ${script(loop)}, env: { TOKEN: "${SECRET}", HALF: "${half}", REST: "${rest}" }, secretKeys: ["TOKEN"],
      });
      say("status", await status());
      if (version < 6) setTimeout(next, 100 + version * 7);
      else setTimeout(async () => { await call("stop"); say("end", await status()); }, 200);`);
    const first = await said<ServiceStatus>("1 status");
    const last = await said<ServiceStatus>("6 status");
    expect(last).toEqual(first);
    expect(last).toMatchObject({ state: "running", restarts: 0 });
    expect(await said("6 end")).toMatchObject({ state: "stopped", pid: null });
    expect(runs(first.pid!)).toBe(false);
    // The stop can cut the last line, and then nothing follows that could be the rest of a secret.
    const lines = log().split("\n").slice(0, -1).filter(Boolean);
    const numbers = lines.flatMap((line) => (line.startsWith("line ") ? [Number(line.slice(5))] : []));
    expect(numbers.length).toBeGreaterThan(15);
    expect(numbers).toEqual(numbers.map((_, at) => at + 1));
    expect(new Set(lines.filter((line) => !line.startsWith("line ")))).toEqual(new Set(["[secret]"]));
    // Nobody can read what travels between the versions.
    expect(await said("2 readable")).toBe(false);
  }, 30_000);

  it("is found as ended when it ends in the middle of the switch, with its code, and starts again with its env", async () => {
    const { said, log } = daemon(`
      const { call, status, next, plugin } = make();
      if (version === 1) {
        await call("apply", { command: ${script('echo "run $TOKEN"; sleep 0.3; exit 7')}, env: { TOKEN: "${SECRET}" }, secretKeys: ["TOKEN"], restart: "always" });
        say("status", await status());
        await leave();
        await plugin.stopAll();
        // Nothing of this version sees the end.
        Bun.sleepSync(800);
        replace(bun, [import.meta.path, "2"]);
      }
      const wait = async (word, done) => { for (let now; ; await Bun.sleep(10)) if (done((now = await status()))) return say(word, now); };
      await wait("ended", ({ restarts }) => restarts === 1);
      await wait("again", ({ state }) => state === "running");`);
    const first = await said<ServiceStatus>("1 status");
    const ended = await said<ServiceStatus>("2 ended");
    expect(ended).toMatchObject({ state: "waiting", pid: null, restarts: 1, lastExit: { code: 7 } });
    const again = await said<ServiceStatus>("2 again");
    expect(again.pid).not.toBe(first.pid);
    await until(() => log().startsWith("run [secret]\nrun [secret]\n"), "the second run in the log");
  }, 30_000);

  it("keeps its wait before the next start, and the env of one that an op stopped", async () => {
    const { said } = daemon(
      `
      const { call, status, next } = make();
      if (version === 1) {
        await call("apply", { command: ["sh", "-c", "exit 3"], env: { TOKEN: "x" }, restart: "always" });
        while ((await status()).state !== "waiting") await Bun.sleep(5);
        say("status", await status());
        return void next();
      }
      if (version === 2) {
        say("status", await status());
        while ((await status()).restarts < 2) await Bun.sleep(5);
        say("later", await status());
        await call("stop");
        return void next();
      }
      say("status", await status());
      say("start", (await call("start")).status);`.replaceAll("return void next();", "await next();"),
    );
    const waiting = await said<ServiceStatus>("1 status");
    expect(waiting).toMatchObject({ state: "waiting", restarts: 1, lastExit: { code: 3 } });
    expect(await said("2 status")).toEqual(waiting);
    expect((await said<ServiceStatus>("2 later")).lastExit!.at).toBeGreaterThanOrEqual(waiting.restartAt!);
    expect(await said("3 status")).toMatchObject({ state: "stopped" });
    expect(await said("3 start")).toMatchObject({ state: "running" });
  }, 30_000);

  it("ends with the daemon when somebody stops it in the middle of an update", async () => {
    const { said, child } = daemon(`
      const { call, status, next, plugin } = make();
      await call("apply", { command: ["sleep", "30"] });
      await leave();
      await plugin.stopAll();
      say("along", (await status()).pid);
      // What the first signal does (main.ts).
      stopForGood();
      await plugin.stopAll();
      say("stopped", await status());
      process.exit(0);`);
    const pid = await said<number>("1 along");
    expect(await said("1 stopped")).toMatchObject({ pid: null });
    expect(await child.exited).toBe(0);
    expect(runs(pid)).toBe(false);
  }, 30_000);

  it.each([
    ["before anybody took it", "replace(bun, [old]);"],
    [
      "while it runs",
      "const { next, plugin } = make(); process.execPath = bun; await leave(); await plugin.stopAll(); replace(bun, [old]);",
    ],
  ])(
    "ends %s when a version comes back that cannot go on with it, which then starts exactly one",
    async (_, back) => {
      const data = tempFolder();
      const old = join(data, "old.ts");
      const count = "echo $$ >> $KITSHN_DATA_DIR/pids; exec sleep 30";
      const { said } = daemon(
        `const old = ${JSON.stringify(old)};
      if (version === 1) {
        const { call, status, next } = make();
        await call("apply", { command: ${script(count)} });
        const pids = data + "/apps/bot/data/pids";
        while (!existsSync(pids) || readFileSync(pids, "utf8") === "") await Bun.sleep(5);
        await next();
      }
      // This version crashes, or goes back later.
      ${back}`,
        data,
      );
      // It starts each app that should run, as every version from before.
      writeFileSync(
        old,
        `import { servicePlugin } from ${JSON.stringify(join(import.meta.dirname, "plugins/service.ts"))};
      servicePlugin({ data: ${JSON.stringify(data)}, baseEnv: { PATH: process.env.PATH } });
      await Bun.sleep(300);
      console.log("old serves " + JSON.stringify(true));
      setInterval(() => {}, 1000);`,
      );
      await said("old serves");
      const pids = () =>
        readFileSync(join(data, "apps", "bot", "data", "pids"), "utf8")
          .trim()
          .split("\n")
          .map(Number);
      await until(() => pids().length === 2, "the app of the old version", 5000);
      await Bun.sleep(300);
      expect(pids()).toHaveLength(2);
      expect(pids().map(runs)).toEqual([false, true]);
    },
    30_000,
  );
});
