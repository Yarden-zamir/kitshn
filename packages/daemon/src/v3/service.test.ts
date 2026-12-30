// An app of `service()` from a version before 3.0 that still runs. Here a small daemon has only this plugin. Its first
// version stands for the one from before, which started the app.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { tempFolder, until } from "./testkit.ts";

const runs = (pid: number) =>
  /^[^Z\s]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
const RECORD = { cardId: "bot", port: 4567, hostnames: ["bot.example.com"], running: true, hasEnv: true };

/** `body` runs in each later version, and `next` is the update. `script` is the app. The version `older` is one from before
 * again, which only says what it got. */
function daemon(script: string, body: string, older = 0) {
  const data = tempFolder();
  const folder = join(data, "apps", "bot");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "service.json"), JSON.stringify(RECORD));
  spawnSync("mkfifo", [join(data, "out")]);
  const file = join(data, "daemon.ts");
  const from = (name: string) => JSON.stringify(join(import.meta.dirname, name));
  writeFileSync(
    file,
    `#!${process.execPath}
    // An update looks for this word in the program that it starts: KITSHN_PARCEL.
    import { constants, openSync, readFileSync, existsSync } from "node:fs";
    import { adopt, leave, replace, takePrograms } from ${from("../kept.ts")};
    import { oldServices } from ${from("plugins/service.ts")};
    const bun = process.execPath;
    process.execPath = import.meta.path;
    const version = Number(process.argv[2] ?? 1);
    const data = ${JSON.stringify(data)};
    const say = (word, value) => console.log(version + " " + word + " " + JSON.stringify(value));
    adopt();
    const next = async (stop = async () => {}) => {
      await leave();
      await stop();
      replace(bun, [import.meta.path, String(version + 1)]);
    };
    if (version === 1) {
      const fd = openSync(data + "/out", constants.O_RDWR);
      const app = Bun.spawn(["sh", "-c", ${JSON.stringify(script)}], { cwd: data, stdin: "ignore", stdout: fd, stderr: fd });
      say("pid", app.pid);
      takePrograms(() => [{ pid: app.pid, files: [fd], info: { cardId: "bot", env: { values: { TOKEN: "x" } }, entry: { streak: 3 } } }]);
      await next();
    } else if (version === ${older}) {
      say("info", takePrograms(() => []));
    } else {
      const plugin = oldServices({ data, onEnd: () => say("ended", look()) });
      const look = () => ({ issue: plugin.issues("box").get("bot").detail, addresses: plugin.exposures().map(({ hostname }) => hostname) });
      ${body}
      setInterval(() => {}, 1000);
    }`,
  );
  chmodSync(file, 0o700);
  const child = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "inherit" });
  let text = "";
  void (async () => {
    for await (const part of child.stdout.pipeThrough(new TextDecoderStream())) text += part;
  })();
  const said = async <T>(word: string): Promise<T> => {
    const line = () => text.split("\n").find((each) => each.startsWith(`${word} `));
    await until(() => line() !== undefined, `${word} in ${text}`, 15_000);
    return JSON.parse(line()!.slice(word.length + 1)) as T;
  };
  onTestFinished(async () => {
    child.kill("SIGKILL");
    const pid = await said<number>("1 pid");
    if (runs(pid)) process.kill(pid, "SIGKILL");
  });
  return { said, child, data };
}
interface Look {
  readonly issue: string;
  readonly addresses: readonly string[];
}
/** What a person runs on the machine: the line of `kitshn run --sh`. */
const lineOf = (issue: string) =>
  /^It runs without Docker\. To stop it: kitshn run box --sh '(.*)'$/.exec(issue)![1]!;

describe.skipIf(process.platform === "win32")("an app without Docker over an update", () => {
  it("goes on with its address and its output, until a person runs the command that its card names", async () => {
    // More than a pipe holds: it only gets out when somebody reads.
    const { said, data } = daemon(
      "while [ ! -e go ]; do sleep 0.05; done; head -c 300000 /dev/zero; touch written; exec sleep 30",
      `say("look", look());
      if (version < 4) await next(plugin.stopAll);`,
    );
    const pid = await said<number>("1 pid");
    const first = await said<Look>("2 look");
    expect(first.addresses).toEqual(["bot.example.com"]);
    expect(await said<Look>("4 look")).toEqual(first);
    writeFileSync(join(data, "go"), "");
    await until(() => existsSync(join(data, "written")), "the output of the app");
    expect(runs(pid)).toBe(true);
    // It is another program by now, so the old line leaves it alone.
    await until(
      () =>
        spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" }).stdout.includes("sleep"),
      "sleep",
    );
    spawnSync("sh", ["-c", lineOf(first.issue)]);
    await Bun.sleep(200);
    expect(runs(pid)).toBe(true);
    // Also one of the same name that got its number, because this daemon did not start it.
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => void other.kill("SIGKILL"));
    const line = lineOf(first.issue).replace(/\w+\$"/, `sleep$"`);
    spawnSync("sh", ["-c", line.replaceAll(new RegExp(`(-p|kill) ${pid}\\b`, "g"), `$1 ${other.pid}`)]);
    await Bun.sleep(200);
    expect(runs(other.pid!)).toBe(true);
    spawnSync("sh", ["-c", line]);
    expect(await said<Look>("4 ended")).toEqual({
      issue: "It ran without Docker, and kitshn does not start it any more.",
      addresses: [],
    });
  }, 30_000);

  it("reaches a version from before again as it came, so that one goes on with it", async () => {
    const { said } = daemon("exec sleep 30", "await next(plugin.stopAll);", 3);
    const pid = await said<number>("1 pid");
    expect(await said("3 info")).toEqual([
      {
        pid,
        files: [expect.any(Number)],
        info: { cardId: "bot", env: { values: { TOKEN: "x" } }, entry: { streak: 3 }, held: [] },
      },
    ]);
  }, 30_000);

  it("ends with the daemon that does not update", async () => {
    const { said } = daemon("exec sleep 30", `await plugin.stopAll(); say("stopped", look());`);
    const pid = await said<number>("1 pid");
    expect((await said<Look>("2 stopped")).addresses).toEqual([]);
    expect(runs(pid)).toBe(false);
  }, 30_000);
});

it("only names an app that does not run, and still backs up its data", async () => {
  const { oldServices } = await import("./plugins/service.ts");
  const data = tempFolder();
  mkdirSync(join(data, "apps", "bot"), { recursive: true });
  mkdirSync(join(data, "apps", "web"));
  writeFileSync(join(data, "apps", "bot", "service.json"), JSON.stringify(RECORD));
  const plugin = oldServices({ data });
  expect([...plugin.issues("box" as never)]).toEqual([
    [
      "bot",
      expect.objectContaining({ kind: "machine_no_docker", detail: expect.stringMatching(/^It ran /) }),
    ],
  ]);
  expect([plugin.services!(), plugin.exposures!(), Object.keys(plugin.ops)]).toEqual([[], [], []]);
  expect(await plugin.backup!("bot" as never)).toEqual({
    paths: [{ name: "data", folder: join(data, "apps", "bot", "data") }],
  });
  expect(await plugin.backup!("web" as never)).toBeNull();
  expect(readFileSync(join(data, "apps", "bot", "service.json"), "utf8")).toBe(JSON.stringify(RECORD));
});
