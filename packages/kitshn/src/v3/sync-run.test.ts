import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runCli } from "./cli.ts";
import type { CliIo, LocalSignal } from "./common.ts";
import { UNPACK_AND_RUN, insidePath, syncFiles } from "./sync-run.ts";
import {
  ask,
  fakeMachine,
  fakeKitshn,
  run,
  type FakeKitshn,
  type FakeMachine,
  type Recorded,
  type Reply,
} from "./testkit.ts";

const STATE = {
  places: [{ placeId: "place-1", name: "box" }],
  cards: [{ id: "place-1", look: "place", placeId: null, capabilities: { place: { config: {} } } }],
  myAsks: [],
  asksToAnswer: [],
  zone: "example.com",
};

/** git with no global or system config, so the hooks of this machine do not run. */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, stdio: "ignore" });

let server: FakeKitshn | undefined;
/** The local folder that the sync sends. */
let dir: string;
/** The TMPDIR of the fake machine, where its scratch folders go. */
let remoteTmp: string;
let stdout: Buffer[];
let lines: string[];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kitshn-sync-local-")));
  remoteTmp = realpathSync(mkdtempSync(join(tmpdir(), "kitshn-sync-remote-")));
  stdout = [];
  lines = [];
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
  rmSync(remoteTmp, { recursive: true, force: true });
});

/** A machine that runs each Session's argv as a real local process with its TMPDIR, frame for frame. */
function processMachine(): FakeMachine {
  return fakeMachine((input) => {
    const argv = input["argv"] as string[];
    const child = spawn(argv[0]!, argv.slice(1), {
      env: { ...process.env, TMPDIR: remoteTmp },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    return {
      ready(session) {
        child.stdout.on("data", (bytes: Buffer) => session.send({ channel: "stdout", stream: 0, bytes }));
        child.stderr.on("data", (bytes: Buffer) => session.send({ channel: "stderr", stream: 0, bytes }));
        child.on("close", (code, signal) => {
          session.send({ channel: "exit", stream: 0, code, signal: signal === null ? null : "INT" });
          session.close(1000);
        });
      },
      frame(session, frame) {
        if (frame.channel === "stdin") {
          child.stdin.write(frame.bytes);
          session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
        }
        if (frame.channel === "close") child.stdin.end();
        if (frame.channel === "signal") child.kill(`SIG${frame.name}`);
      },
    };
  });
}

/** `exec.run` with `wait: true` (the cleanup) runs at once; every other `exec.run` mints a Session. */
function answers(machine: FakeMachine, overrides: (call: Recorded) => Reply | null = () => null) {
  return (call: Recorded): Reply => {
    const own = overrides(call);
    if (own !== null) return own;
    const input = call.input as { argv: string[]; wait?: boolean };
    if (call.path === "/op/exec.run" && input.wait === true) {
      let exitCode = 0;
      try {
        execFileSync(input.argv[0]!, input.argv.slice(1), { env: { ...process.env, TMPDIR: remoteTmp } });
      } catch {
        exitCode = 1;
      }
      return run({
        kind: "done",
        jobId: "j",
        exitCode,
        signal: null,
        stdout: "",
        stderr: "",
        truncated: false,
      });
    }
    return machine.grant(call);
  };
}

/** Local signals that reach every handler that is installed, as the process does. */
function signals() {
  const handlers = new Set<(name: LocalSignal) => void>();
  return {
    send: (name: LocalSignal = "INT") => [...handlers].forEach((handler) => handler(name)),
    get count() {
      return handlers.size;
    },
    io: {
      onSignal: (handler: (name: LocalSignal) => void) => {
        handlers.add(handler);
        return () => void handlers.delete(handler);
      },
    } satisfies Partial<CliIo>,
  };
}

async function cli(
  argv: readonly string[],
  answer: (call: Recorded) => Reply,
  machine: FakeMachine,
  extra: Partial<CliIo> = {},
) {
  server = await fakeKitshn((call) => (call.path === "/op/state.read" ? run(STATE) : answer(call)));
  return runCli(argv, {
    env: { KITSHN_SERVER: server.url, KITSHN_TOKEN: "id:secret" },
    cwd: dir,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    write: (bytes) => void stdout.push(Buffer.from(bytes)),
    writeErr: (bytes) => void lines.push(Buffer.from(bytes).toString()),
    openSocket: machine.open,
    ...extra,
  });
}

const execRuns = () => (server?.calls ?? []).filter((call) => call.path === "/op/exec.run");
const scratchLeft = () => readdirSync(remoteTmp).filter((name) => name.startsWith("kitshn-sync-"));

describe("kitshn run --sync", () => {
  it("sends the files that git shows, runs the command in --cwd, copies --out back and deletes the scratch folder", async () => {
    git(dir, "init", "-q");
    writeFileSync(join(dir, ".gitignore"), "ignored.txt\ndist/\n");
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app/in.txt"), "hello");
    writeFileSync(join(dir, "ignored.txt"), "secret");
    writeFileSync(join(dir, "tracked-then-gone.txt"), "x");
    git(dir, "add", "-A");
    git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
    rmSync(join(dir, "tracked-then-gone.txt"));
    writeFileSync(join(dir, "app/untracked.txt"), "new");
    const machine = processMachine();
    const script =
      "ls -A; ls -A ..; mkdir -p ../dist/sub && tr a-z A-Z < in.txt > ../dist/sub/out.txt && ln -s /etc/hosts ../dist/sub/evil && echo built";
    const code = await cli(
      [
        "run",
        "place-1",
        "--sync",
        "--cwd",
        "app",
        "--out",
        "dist",
        "--out",
        "missing",
        "--env",
        "A=1",
        "--",
        "sh",
        "-c",
        script,
      ],
      answers(machine),
      machine,
    );
    const printed = Buffer.concat(stdout).toString();
    expect(code).toBe(EXIT.ok);
    expect(printed.split("\n").slice(0, -2).sort()).toEqual([".gitignore", "app", "in.txt", "untracked.txt"]);
    expect(printed).toContain("built\n");
    expect(readFileSync(join(dir, "dist/sub/out.txt"), "utf8")).toBe("HELLO");
    // A symlink out of the synced folder stays on the machine.
    expect(existsSync(join(dir, "dist/sub/evil"))).toBe(false);
    expect(lines.join("\n")).toContain("to box (place-1).");
    expect(lines.join("\n")).toContain("--out missing does not exist");
    expect(lines.join("\n")).toContain("points outside");
    expect(execRuns()[0]?.input).toMatchObject({ cardId: "place-1", stdin: true, env: { A: "1" } });
    expect(execRuns()).toHaveLength(2);
    expect(scratchLeft()).toEqual([]);
  });

  it("opens no Session until approval, then retries the same command once and cleans up", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    const machine = processMachine();
    const argv = ["run", "box", "--sync", "--", "cat", "a.txt"];
    expect(
      await cli(
        argv,
        answers(machine, () => ask("a1")),
        machine,
      ),
    ).toBe(EXIT.asked);
    expect(lines.join("\n")).toContain("/ask/a1");
    expect(execRuns()).toHaveLength(1);
    const requested = execRuns()[0]!.input as { argv: string[] };
    expect(machine.sessions).toEqual([]);
    expect(scratchLeft()).toEqual([]);
    await server?.close();

    expect(await cli(argv, answers(machine), machine)).toBe(EXIT.ok);
    // Each Session gets a fresh key. The command under review must stay identical.
    expect(execRuns()).toMatchObject([{ input: { argv: requested.argv } }]);
    expect(Buffer.concat(stdout).toString()).toBe("a");
    expect(scratchLeft()).toEqual([]);
  });

  it("copies back an inside symlink even when --dir passes through a symlink", async () => {
    const linkDir = join(tmpdir(), `kitshn-sync-link-${Date.now()}`);
    symlinkSync(dir, linkDir);
    try {
      const machine = processMachine();
      const code = await cli(
        [
          "run",
          "box",
          "--sync",
          "--dir",
          linkDir,
          "--out",
          "dist",
          "--",
          "sh",
          "-c",
          "mkdir -p dist && printf ok > dist/f && ln -s f dist/link",
        ],
        answers(machine),
        machine,
      );
      expect(code).toBe(EXIT.ok);
      expect(lstatSync(join(dir, "dist/link")).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(dir, "dist/link"), "utf8")).toBe("ok");
    } finally {
      rmSync(linkDir, { force: true });
    }
  });

  it("creates 0700 scratch directories without mkdir -m (Git for Windows MSYS2 compatibility) and preserves child umask", async () => {
    expect(UNPACK_AND_RUN).not.toContain("mkdir -m");
    writeFileSync(join(dir, "a.txt"), "a");
    const machine = processMachine();
    const code = await cli(
      [
        "run",
        "box",
        "--sync",
        "--out",
        "out.txt",
        "--",
        "sh",
        "-c",
        'pwd > out.txt; umask >> out.txt; dirname "$(pwd)" >> out.txt',
      ],
      answers(machine),
      machine,
    );
    expect(code).toBe(EXIT.ok);
    const [scratchDir, childUmask, baseDir] = readFileSync(join(dir, "out.txt"), "utf8").trim().split("\n");
    expect(scratchDir).toBeDefined();
    expect(baseDir).toBeDefined();
    // Child runs with the default process umask, not 0077 from the mkdir subshell.
    expect(childUmask).not.toBe("0077");
    // Verify mode 0700 directly on a fresh run while the scratch directory exists.
    let baseMode = 0;
    let dirMode = 0;
    const inspectMachine = fakeMachine((input) => {
      const argv = input["argv"] as string[];
      const child = spawn(argv[0]!, argv.slice(1), {
        env: { ...process.env, TMPDIR: remoteTmp },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.on("error", () => {});
      return {
        ready(session) {
          child.stdout.on("data", (bytes: Buffer) => {
            const text = bytes.toString().trim();
            if (text.startsWith("LIVE:")) {
              const liveDir = text.slice("LIVE:".length);
              dirMode = statSync(liveDir).mode & 0o777;
              baseMode = statSync(join(liveDir, "..")).mode & 0o777;
            }
            session.send({ channel: "stdout", stream: 0, bytes });
          });
          child.stderr.on("data", (bytes: Buffer) => session.send({ channel: "stderr", stream: 0, bytes }));
          child.on("close", (c, s) => {
            session.send({ channel: "exit", stream: 0, code: c, signal: s === null ? null : "INT" });
            session.close(1000);
          });
        },
        frame(session, frame) {
          if (frame.channel === "stdin") {
            child.stdin.write(frame.bytes);
            session.send({ channel: "credit", stream: 0, bytes: frame.bytes.byteLength });
          }
          if (frame.channel === "close") child.stdin.end();
        },
      };
    });
    await server?.close();
    const code2 = await cli(
      ["run", "box", "--sync", "--out", "a.txt", "--", "sh", "-c", 'printf "LIVE:%s\\n" "$(pwd)"'],
      answers(inspectMachine),
      inspectMachine,
    );
    expect(code2).toBe(EXIT.ok);
    expect(baseMode).toBe(0o700);
    expect(dirMode).toBe(0o700);
  });

  it("exits with the code of the command and deletes the scratch folder when it fails", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    const machine = processMachine();
    const code = await cli(
      ["run", "box", "--sync", "--out", "a.txt", "--", "sh", "-c", "exit 4"],
      answers(machine),
      machine,
    );
    expect(code).toBe(4);
    expect(scratchLeft()).toEqual([]);
    expect(execRuns()).toHaveLength(2);
  });

  it("sends Ctrl-C to the command, skips --out and still deletes the scratch folder", async () => {
    const machine = processMachine();
    const signal = signals();
    const running = cli(
      [
        "run",
        "box",
        "--sync",
        "--out",
        "x",
        "--",
        "sh",
        "-c",
        'trap "exit 130" INT; echo started; while :; do sleep 0.05; done',
      ],
      answers(machine),
      machine,
      signal.io,
    );
    for (let tries = 0; !Buffer.concat(stdout).toString().includes("started") && tries < 400; tries++)
      await new Promise((done) => setTimeout(done, 10));
    signal.send("INT");
    expect(await running).toBe(130);
    expect(lines.join("\n")).toContain("--out is not copied back");
    expect(scratchLeft()).toEqual([]);
    expect(signal.count).toBe(0);
  });

  it.each(
    [
      ["run", "box", "--out", "dist", "--", "true"],
      ["run", "box", "--sync", "--out", "../x", "--", "true"],
      ["run", "box", "--sync", "--out", "/etc", "--", "true"],
      ["run", "box", "--sync", "--cwd", "a/../../b", "--", "true"],
      ["run", "box", "--sync", "--json", "--", "true"],
      ["run", "box", "--sync"],
    ].map((argv) => ({ argv })),
  )("refuses invalid sync arguments $argv", async ({ argv }) => {
    const machine = processMachine();
    expect(await cli(argv, answers(machine), machine)).toBe(EXIT.usage);
    expect(execRuns()).toEqual([]);
  });
});

describe("syncFiles", () => {
  it("outside a git repo, sends every file but .git and node_modules, and no symlink that leaves the folder", () => {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules/x"), { recursive: true });
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, "src/a.ts"), "");
    writeFileSync(join(dir, "node_modules/x/i.js"), "");
    writeFileSync(join(dir, ".git/HEAD"), "");
    symlinkSync("src/a.ts", join(dir, "inside"));
    symlinkSync("/etc/hosts", join(dir, "outside"));
    symlinkSync("nothing", join(dir, "dangling"));
    const warned: string[] = [];
    expect(syncFiles(dir, (line) => warned.push(line)).sort()).toEqual(["inside", "src/a.ts"]);
    expect(warned).toHaveLength(2);
    expect(lstatSync(join(dir, "inside")).isSymbolicLink()).toBe(true);
  });
});

describe("insidePath", () => {
  it("keeps a relative path inside the folder, and refuses the rest", () => {
    expect(insidePath("./dist//a/", "--out")).toBe("dist/a");
    expect(insidePath("dist\\a", "--out")).toBe("dist/a");
    for (const bad of ["", ".", "/abs", "C:/x", "a/../..", ".."])
      expect(() => insidePath(bad, "--out")).toThrow();
  });
});
