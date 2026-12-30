import type { JobId } from "@kitshn/core/client";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { selfCommand } from "./self.ts";
import { recoveryFiles } from "./connect.ts";
import { createServer } from "node:net";
import {
  JOB_FILES,
  PIPE_GRACE_MS,
  type ShimExit,
  type ShimSpec,
  shimSocket,
  wireFrame,
  writeJsonFile,
} from "./job-shim.ts";
import {
  type JobEvent,
  JobHandle,
  type JobSink,
  Jobs,
  SHIM_EXIT_WAIT_MS,
  SHIM_START_MS,
  utf8Prefix,
} from "./jobs.ts";
import { holdTimers, SHIM, tempFolder, until } from "./testkit.ts";

const J = (id: string) => id as JobId;

/** Jobs in a temp folder with real job-shims; `connected` says whether reports reach kitshn. */
function jobsIn(
  data = tempFolder(),
  connected = { value: true },
  now = () => Date.now(),
  shim: () => readonly [string, ...string[]] = selfCommand,
) {
  const reports: Array<{ jobId: string; event: JobEvent }> = [];
  const jobs = new Jobs({
    data,
    shimCommand: async () => shim(),
    log: () => {},
    now,
    report: (jobId, event) => {
      if (!connected.value) return false;
      reports.push({ jobId, event });
      return true;
    },
  });
  onTestFinished(() => jobs.close());
  return { jobs, data, reports, connected };
}

const gone = (pid: number) => {
  try {
    return !process.kill(pid, 0);
  } catch {
    return true;
  }
};

function collect() {
  const text = { stdout: "", stderr: "" };
  let exit: ShimExit | null = null;
  const sink: JobSink = {
    async output(bytes, channel) {
      text[channel] += new TextDecoder().decode(bytes);
    },
    exit(end) {
      exit = end;
    },
    replaced() {},
  };
  return { sink, text, exit: () => exit };
}

const sh = (script: string, stdin = false) => ({
  argv: ["sh", "-c", script] as [string, ...string[]],
  cwd: "/",
  env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
  stdin,
});

it("recovers only pending exits and keeps acknowledged spools out of reconnects", async () => {
  const clock = { now: Date.now() };
  const first = jobsIn(tempFolder(), { value: false }, () => clock.now);
  for (let i = 0; i < 40; i++) {
    const id = J("old-" + i);
    first.jobs.openSession(id);
    first.jobs.closeSession(id, { code: 0, signal: null });
    first.jobs.acknowledge(id);
  }
  const pending = J("pending");
  first.jobs.openSession(pending);
  first.jobs.closeSession(pending, { code: 1, signal: null });
  const { jobs, reports } = jobsIn(first.data, { value: true }, () => clock.now);
  await jobs.recover();
  jobs.flushReports();
  expect(reports.map((row) => row.jobId)).toEqual([pending, pending]);
  jobs.acknowledge(pending);
  jobs.flushReports();
  expect(reports).toHaveLength(2);
  expect(existsSync(jobs.folder("old-1"))).toBe(true);
  clock.now += 8 * 86400_000;
  await jobs.prune();
  expect(existsSync(jobs.folder("old-1"))).toBe(false);
  expect(existsSync(jobs.folder(pending))).toBe(false);
});

describe.skipIf(process.platform === "win32")("Jobs and the job-shim", { timeout: SHIM.timeout }, () => {
  it("recovers a failed shim lookup after disconnect, without overwriting an existing Job", async () => {
    const data = tempFolder();
    const first = new Jobs({
      data,
      shimCommand: async () => {
        throw new Error("missing shim");
      },
      log: () => {},
      report: () => false,
    });
    const id = J("missing");
    await expect(first.start(id, sh("true"))).rejects.toThrow("missing shim");
    first.close();
    const { jobs, reports } = jobsIn(data);
    await jobs.recover();
    expect(reports).toEqual([{ jobId: id, event: { kind: "exit", code: null, signal: null } }]);
    const other = J("existing");
    jobs.openSession(other);
    jobs.failBeforeStart(other);
    expect(reports.at(-1)).toEqual({ jobId: other, event: { kind: "start" } });
  });

  it("runs a process in a shim: live output, the real exit, the spool and the reports", async () => {
    const { jobs, reports } = jobsIn();
    const seen = collect();
    const handle = await jobs.start(J("j1"), sh("echo out; echo err >&2; exit 7"), seen.sink);
    const exit = await handle.ended;
    expect(exit).toMatchObject({ code: 7, signal: null });
    await until(() => seen.exit() !== null, "the exit of the sink");
    expect(seen.text).toEqual({ stdout: "out\n", stderr: "err\n" });
    await until(() => reports.length === 2, "two reports");
    expect(reports).toEqual([
      { jobId: "j1", event: { kind: "start" } },
      { jobId: "j1", event: { kind: "exit", code: 7, signal: null } },
    ]);
    const folder = jobs.folder("j1");
    expect(statSync(join(folder, JOB_FILES.out)).mode & 0o777).toBe(0o600);
    expect(jobs.output(J("j1"), { out: 0, err: 0 }, 1024)).toEqual({
      out: "out\n",
      err: "err\n",
      next: { out: 4, err: 4 },
      done: true,
    });
    // A job id runs once.
    await expect(jobs.start(J("j1"), sh("true"))).rejects.toThrow("already ran");
  });

  it("knows a Job from the moment that its start came, and also after its end", async () => {
    const { jobs } = jobsIn();
    expect(jobs.knows(J("known"))).toBe(false);
    // Before anything of it runs, so nobody takes a Job that is about to start for one that never came.
    const start = jobs.start(J("known"), sh("true"));
    expect(jobs.knows(J("known"))).toBe(true);
    await (
      await start
    ).ended;
    expect([jobs.knows(J("known")), jobs.knows(J("other"))]).toEqual([true, false]);
  });

  it("masks the values of maskValues in the live output and the spool, even split across writes", async () => {
    const { jobs } = jobsIn();
    const seen = collect();
    const script = "printf 'key=s3cr'; sleep 0.2; printf 'et-v4lue\\n'; echo s3cret-v4lue >&2; printf 'end'";
    const handle = await jobs.start(
      J("masked"),
      { ...sh(script), maskValues: ["s3cret-v4lue", "ab"] },
      seen.sink,
    );
    await handle.ended;
    await until(() => seen.exit() !== null, "the exit of the sink");
    expect(seen.text).toEqual({ stdout: "key=[secret]\nend", stderr: "[secret]\n" });
    expect(jobs.output(J("masked"), { out: 0, err: 0 }, 1024)).toMatchObject({
      out: "key=[secret]\nend",
      err: "[secret]\n",
    });
  });

  describe("on a full disk", () => {
    /** Jobs whose shims have a disk with this room (full-disk.fixture.ts). */
    const onDisk = (env: Record<string, string>, data = tempFolder()) => {
      const [bun, main] = selfCommand() as readonly [string, string];
      const preload = join(import.meta.dirname, "full-disk.fixture.ts");
      const vars = Object.entries(env).map(([name, value]) => `${name}=${value}`);
      return jobsIn(data, undefined, undefined, () => ["env", ...vars, bun, "--preload", preload, main]);
    };
    const NOTE = "\nkitshn: The disk of this machine is full, so it did not save the rest of this output.\n";
    const exits = (reports: { jobId: string; event: JobEvent }[]) =>
      reports.filter(({ event }) => event.kind === "exit");

    it.each([
      ["the first", 0],
      ["a later", 100_000],
    ])("a Job goes on when %s write of its output fails, and says so once", async (_, room) => {
      const { jobs, reports } = onDisk({ FULL_AFTER: String(room) });
      const seen = collect();
      // More than a pipe holds, on both outputs, and a secret that comes in two parts after the disk got full.
      const much = "head -c 3000000 /dev/zero | tr '\\0' x";
      const secret = "printf 'key=s3cr'; sleep 0.2; printf 'et-v4lue\\n'";
      const process_ = { ...sh(`${much}; ${much} >&2; ${secret}; exit 7`), maskValues: ["s3cret-v4lue"] };
      const handle = await jobs.start(J("full"), process_, seen.sink);
      expect(await handle.ended).toMatchObject({ code: 7, signal: null });
      await until(() => seen.exit() !== null, "the exit of the sink", SHIM.waitMs);
      const { stdout, stderr } = seen.text;
      expect(stderr.split(NOTE)).toHaveLength(2);
      // What the program wrote and nothing else, as somebody can pipe it into a file.
      expect(stdout).toBe("x".repeat(3_000_000) + "key=[secret]\n");
      expect(stderr.replace(NOTE, "")).toBe("x".repeat(3_000_000));
      expect(exits(reports)).toEqual([{ jobId: "full", event: { kind: "exit", code: 7, signal: null } }]);
      // What was there stays, and says at its end that more came. With no room at all, only the live output says it.
      const { out, err, done } = jobs.output(J("full"), { out: 0, err: 0 }, 10_000_000);
      expect(out + err).toBe(room === 0 ? "" : "x".repeat(room - NOTE.length) + NOTE);
      expect(done).toBe(true);
    });

    it("says it in each output that lost a part, and leaves a whole one as it is", async () => {
      const { jobs } = onDisk({ FULL_AFTER: "20000" });
      const spools = async (id: string, after: string) => {
        const flood = "head -c 50000 /dev/zero | tr '\\0' e >&2";
        const first = "printf '%0200d' 7";
        await (
          await jobs.start(J(id), sh(`${first}; sleep 0.3; ${flood}; sleep 0.3; ${after}`))
        ).ended;
        const { out, err } = jobs.output(J(id), { out: 0, err: 0 }, 1_000_000);
        expect(err.endsWith(NOTE)).toBe(true);
        return out;
      };
      const line = "0".repeat(199) + "7";
      expect(await spools("more", "echo the result is 42")).toBe(line.slice(0, -NOTE.length) + NOTE);
      expect(await spools("whole", "true")).toBe(line);
    });

    it("the end of a Job reaches the daemon when nobody can save it", async () => {
      const { jobs, reports } = onDisk({ FULL_UNTIL: "/never" });
      const handle = await jobs.start(J("end"), sh("echo hi; exit 3"));
      expect(await handle.ended).toMatchObject({ code: 3 });
      await until(() => exits(reports).length === 1, "the report");
      expect(reports.at(-1)).toEqual({ jobId: "end", event: { kind: "exit", code: 3, signal: null } });
    });

    it.each(["the next daemon", "room on the disk"])("the end of a Job waits for %s", async (what) => {
      const data = tempFolder();
      const room = join(data, "room");
      const { jobs } = onDisk({ FULL_UNTIL: room }, data);
      const handle = await jobs.start(J("alone"), sh("sleep 0.5; exit 3"));
      jobs.close();
      const { shimPid } = JSON.parse(readFileSync(join(handle.folder, JOB_FILES.info), "utf8"));
      await Bun.sleep(1500);
      expect(existsSync(join(handle.folder, JOB_FILES.exit))).toBe(false);
      expect(gone(shimPid)).toBe(false);
      if (what === "room on the disk") {
        writeFileSync(room, "");
        await until(() => gone(shimPid), "the end of the shim", SHIM.waitMs);
      }
      const next = jobsIn(data);
      await next.jobs.recover();
      await until(() => exits(next.reports).length === 1, "the report", SHIM.waitMs);
      expect(next.reports).toEqual([{ jobId: "alone", event: { kind: "exit", code: 3, signal: null } }]);
      await until(() => gone(shimPid), "the end of the shim", SHIM.waitMs);
    });

    it("the end is there for the next daemon until kitshn confirms it, and then the shim leaves", async () => {
      const data = tempFolder();
      let time = Date.now();
      const daemon = () => jobsIn(data, undefined, () => time);
      const { jobs, reports } = onDisk({ FULL_UNTIL: "/never" }, data);
      const handle = await jobs.start(J("kept"), sh("echo hi; exit 3"));
      const { shimPid } = JSON.parse(readFileSync(join(handle.folder, JOB_FILES.info), "utf8"));
      // It started long ago, and its log still stays for the days after its end.
      const start = time / 1000 - 9 * 24 * 60 * 60;
      utimesSync(join(handle.folder, JOB_FILES.info), start, start);
      // No daemon can write the end either.
      mkdirSync(join(handle.folder, `${JOB_FILES.exit}.${process.pid}.tmp`));
      await until(() => exits(reports).length === 1, "the first report", SHIM.waitMs);
      jobs.close();
      // Longer than the shim waits before it looks again.
      await Bun.sleep(2500);
      const next = daemon();
      await next.jobs.recover();
      await until(() => exits(next.reports).length === 1, "the next report", SHIM.waitMs);
      expect(next.reports).toEqual([{ jobId: "kept", event: { kind: "exit", code: 3, signal: null } }]);
      expect(gone(shimPid)).toBe(false);
      next.jobs.acknowledge(J("kept"));
      await until(() => gone(shimPid), "the end of the shim", SHIM.waitMs);
      expect(existsSync(join(handle.folder, JOB_FILES.exit))).toBe(false);
      // A log that somebody follows ends, and a restart does not call the Job lost.
      expect(next.jobs.output(J("kept"), { out: 0, err: 0 }, 100)).toMatchObject({ out: "hi\n", done: true });
      const last = daemon();
      await last.jobs.recover();
      expect(last.reports).toEqual([]);
      await last.jobs.prune();
      expect(existsSync(handle.folder)).toBe(true);
      time += 8 * 24 * 60 * 60 * 1000;
      await last.jobs.prune();
      expect(existsSync(handle.folder)).toBe(false);
    });

    it("the shim keeps the end for an hour after the last daemon, also when that one came late", async () => {
      const data = tempFolder();
      const clock = join(data, "clock");
      const hours = (count: number) => writeFileSync(clock, String(count * 60 * 60 * 1000));
      const { jobs } = onDisk({ FULL_UNTIL: "/never", CLOCK: clock }, data);
      const handle = await jobs.start(J("late"), sh("exit 3"));
      const { shimPid } = JSON.parse(readFileSync(join(handle.folder, JOB_FILES.info), "utf8"));
      mkdirSync(join(handle.folder, `${JOB_FILES.exit}.${process.pid}.tmp`));
      jobs.close();
      await Bun.sleep(500);
      hours(2);
      const next = jobsIn(data);
      await next.jobs.recover();
      await until(() => exits(next.reports).length === 1, "the report", SHIM.waitMs);
      next.jobs.close();
      await Bun.sleep(2500);
      expect(gone(shimPid)).toBe(false);
      hours(3.1);
      await until(() => gone(shimPid), "the end of the shim", SHIM.waitMs);
    });

    it("the daemon keeps an end in memory until it can save it or kitshn has it", async () => {
      const { jobs, reports } = jobsIn();
      const ends = async (id: string) => {
        const handle = await jobs.start(J(id), sh("cat; exit 5", true));
        // As good as a full disk: nobody can write a new file there.
        chmodSync(handle.folder, 0o500);
        onTestFinished(() => chmodSync(handle.folder, 0o700));
        await handle.endStdin();
        await handle.ended;
        await until(() => exits(reports).some(({ jobId }) => jobId === id), "the report");
        expect(jobs.output(J(id), { out: 0, err: 0 }, 100).done).toBe(true);
        return handle.folder;
      };
      const saved = await ends("saved");
      chmodSync(saved, 0o700);
      jobs.flushReports();
      expect(exits(reports)).toHaveLength(2);
      expect(JSON.parse(readFileSync(join(saved, JOB_FILES.exit), "utf8"))).toMatchObject({ code: 5 });
      jobs.acknowledge(J("saved"));
      await ends("heard");
      jobs.acknowledge(J("heard"));
      jobs.flushReports();
      expect(exits(reports)).toHaveLength(3);
      expect(exits(reports).at(-1)).toEqual({
        jobId: "heard",
        event: { kind: "exit", code: 5, signal: null },
      });
    });
  });

  it("passes stdin through, and a stop ends the whole process group", async () => {
    const { jobs } = jobsIn();
    const seen = collect();
    const echo = await jobs.start(J("cat"), sh("cat", true), seen.sink);
    await echo.stdin(new TextEncoder().encode("hello\n"));
    await echo.endStdin();
    expect(await echo.ended).toMatchObject({ code: 0 });
    await until(() => seen.text.stdout === "hello\n", "the echoed stdin");
    // A child in the background of the program goes too.
    const group = await jobs.start(J("group"), sh("sleep 30 & echo $! ; wait"), collect().sink);
    await until(
      () => readFileSync(join(jobs.folder("group"), JOB_FILES.out), "utf8").includes("\n"),
      "the pid",
      SHIM.waitMs,
    );
    const child = Number(readFileSync(join(jobs.folder("group"), JOB_FILES.out), "utf8").trim());
    await jobs.stop(J("group"), "TERM");
    expect(await group.ended).toMatchObject({ code: null, signal: "TERM" });
    await until(
      () => {
        try {
          process.kill(child, 0);
          return false;
        } catch {
          return true;
        }
      },
      "the end of the child in the background",
      SHIM.waitMs,
    );
  });

  it("stops a program that runs past its timeoutMs (an Action's timeoutMs), in the shim", async () => {
    const { jobs } = jobsIn();
    const started = Date.now();
    const slow = await jobs.start(J("slow"), { ...sh("sleep 30"), timeoutMs: 1000 }, collect().sink);
    expect(await slow.ended).toMatchObject({ code: null, signal: "TERM" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps a Job running across a daemon restart, and the new daemon hears its end", async () => {
    const data = tempFolder();
    const identity = { server: "https://kit.example", machineId: "m1" };
    // The program ends only once the new daemon follows it, however long the restart takes.
    const go = join(tempFolder(), "go");
    const first = jobsIn(recoveryFiles(data, identity).folder);
    await first.jobs.start(
      J("long"),
      sh(`echo a; while [ ! -e "${go}" ]; do sleep 0.02; done; echo b; exit 3`),
    );
    expect([first.jobs.uses("/"), first.jobs.uses("/srv")]).toEqual([true, false]);
    // The daemon stops: the shim keeps its program running.
    first.jobs.close();
    const foreign = jobsIn(recoveryFiles(data, { ...identity, machineId: "m2" }).folder);
    await foreign.jobs.recover();
    expect(foreign.jobs.get(J("long"))).toBeNull();
    const second = jobsIn(recoveryFiles(data, identity).folder);
    await second.jobs.recover();
    const handle = second.jobs.get(J("long"));
    expect(handle).not.toBeNull();
    expect([second.jobs.uses("/"), second.jobs.uses("/srv")]).toEqual([true, false]);
    // A shim of an older version does not say where its program runs, so every folder counts as used.
    const info = join(second.jobs.folder("long"), JOB_FILES.info);
    const { cwd, ...older } = JSON.parse(readFileSync(info, "utf8")) as Record<string, unknown>;
    expect(cwd).toBe("/");
    writeJsonFile(info, older);
    expect(second.jobs.uses("/srv")).toBe(true);
    writeFileSync(go, "");
    expect(await handle!.ended).toMatchObject({ code: 3 });
    expect(second.jobs.uses("/")).toBe(false);
    await until(() => second.reports.length === 1, "the exit report");
    expect(second.reports).toEqual([{ jobId: "long", event: { kind: "exit", code: 3, signal: null } }]);
    expect(second.jobs.output(J("long"), { out: 0, err: 0 }, 100).out).toBe("a\nb\n");
    foreign.jobs.flushReports();
    expect(foreign.reports).toEqual([]);
    expect(() => foreign.jobs.output(J("long"), { out: 0, err: 0 }, 100)).toThrow("has no output");
  });

  it("reports a Job lost when its shim is gone with no end, and a failed start with its reason", async () => {
    const { jobs, data, reports } = jobsIn();
    const folder = jobs.folder("gone");
    mkdirSync(folder, { recursive: true });
    // A shim pid that no process has.
    writeFileSync(
      join(folder, JOB_FILES.info),
      JSON.stringify({ v: 1, jobId: "gone", shimPid: 2 ** 22 + 7, childPid: 2 ** 22 + 8, startedAt: 1 }),
    );
    await jobs.recover();
    expect(reports).toEqual([{ jobId: "gone", event: { kind: "lost" } }]);
    expect(JSON.parse(readFileSync(join(folder, JOB_FILES.exit), "utf8"))).toMatchObject({ lost: true });
    await expect(jobs.start(J("bad"), { ...sh(""), argv: ["/no/such/program"] })).rejects.toThrow();
    expect(reports.at(-1)).toEqual({ jobId: "bad", event: { kind: "exit", code: null, signal: null } });
    expect(existsSync(join(data, "jobs"))).toBe(true);
  });

  describe("a script", () => {
    /** `$0` first, so a test sees where it was. */
    const script = (text: string, name = "deploy.sh") => ({
      ...sh(""),
      argv: ["/bin/sh", name, "a b"] as [string, ...string[]],
      script: { at: 1, text: `echo "$0"\n${text}` },
    });
    const files = (folder: string) =>
      (readdirSync(folder, { recursive: true }) as string[]).filter((name) => name.startsWith("script"));
    /** Starts it, and waits until it runs. */
    const running = async (from: ReturnType<typeof jobsIn>, text: string) => {
      const id = J("script");
      const handle = await from.jobs.start(id, script(`${text}\n`));
      await until(() => from.jobs.output(id, { out: 0, err: 0 }, 1000).out !== "", "the script");
      expect(files(handle.folder)).toEqual(["script", "script/deploy.sh"]);
      return handle;
    };

    it("runs with its arguments and stdin, only for this user, and no process list shows it", async () => {
      const { jobs } = jobsIn();
      const seen = collect();
      const mode = process.platform === "darwin" ? "stat -f %Lp" : "stat -c %a";
      const text = [
        `echo "$1"`,
        `${mode} "$0" "$(dirname "$0")"`,
        `ps -ww -o args= -p $$`,
        "cat",
        "# SECRET-WORD",
      ];
      const process_ = { ...script(text.join("\n")), stdin: true };
      const handle = await jobs.start(J("s1"), process_, seen.sink);
      await handle.stdin(new TextEncoder().encode("typed"));
      await handle.endStdin();
      expect(await handle.ended).toMatchObject({ code: 0 });
      await until(() => seen.exit() !== null, "the exit");
      const path = join(handle.folder, "script", "deploy.sh");
      expect(seen.text.stdout.split("\n")).toEqual([
        path,
        "a b",
        "600",
        "700",
        `/bin/sh ${path} a b`,
        "typed",
      ]);
      expect(files(handle.folder)).toEqual([]);
    });

    it.each([
      ["a failure", "exit 3", { code: 3 }],
      ["its own signal", "kill -KILL $$", { signal: "KILL" }],
    ])("leaves no file after %s", async (_, text, end) => {
      const { jobs } = jobsIn();
      const handle = await jobs.start(J("s2"), script(text));
      expect(await handle.ended).toMatchObject(end);
      expect(files(handle.folder)).toEqual([]);
    });

    it("leaves no file after a stop and after a time limit", async () => {
      const from = jobsIn();
      const handle = await running(from, "sleep 60");
      await from.jobs.stop(J("script"), "TERM");
      expect(await handle.ended).toMatchObject({ signal: "TERM" });
      expect(files(handle.folder)).toEqual([]);
      const late = await from.jobs.start(J("late"), { ...script("sleep 60"), timeoutMs: 100 });
      expect(await late.ended).toMatchObject({ signal: "TERM" });
      expect(files(late.folder)).toEqual([]);
    });

    it("leaves no file when its program does not exist or its name leads elsewhere", async () => {
      const { jobs, data } = jobsIn();
      const none = { ...script(""), argv: ["/no/such/program", "x"] as [string, ...string[]] };
      await expect(jobs.start(J("none"), none)).rejects.toThrow("/no/such/program");
      expect(files(jobs.folder("none"))).toEqual([]);
      await expect(jobs.start(J("up"), script("", "../../out.sh"))).rejects.toThrow("no safe name");
      expect(
        (readdirSync(data, { recursive: true }) as string[]).filter((name) => name.endsWith(".sh")),
      ).toEqual([]);
    });

    it("never writes through a link that stands in its place", async () => {
      const folder = tempFolder();
      const elsewhere = tempFolder();
      symlinkSync(elsewhere, join(folder, JOB_FILES.script));
      const [program, ...args] = selfCommand();
      const shim = Bun.spawn([program, ...args, "job-shim", folder], {
        stdin: new TextEncoder().encode(JSON.stringify({ jobId: "l", ...script("touch /tmp/never") })),
        stdout: "pipe",
      });
      expect(await new Response(shim.stdout).text()).toContain("EEXIST");
      expect(readdirSync(elsewhere)).toEqual([]);
    });

    it("leaves no file when the shim is killed while the daemon runs", async () => {
      const handle = await running(jobsIn(), "sleep 60");
      const info = JSON.parse(readFileSync(join(handle.folder, JOB_FILES.info), "utf8"));
      process.kill(info.shimPid, "SIGKILL");
      expect(await handle.ended).toMatchObject({ lost: true });
      expect(files(handle.folder)).toEqual([]);
      process.kill(-info.childPid, "SIGKILL");
    });

    it("goes on across a restart or an update of the daemon, and leaves no file at its end", async () => {
      const first = jobsIn();
      const { folder } = await running(first, "sleep 1; echo end");
      first.jobs.close();
      expect(files(folder)).toHaveLength(2);
      const { jobs } = jobsIn(first.data);
      await jobs.recover();
      expect(await jobs.get(J("script"))!.ended).toMatchObject({ code: 0 });
      expect(files(folder)).toEqual([]);
    });

    it("leaves no file when it ends while no daemon runs", async () => {
      const from = jobsIn();
      const { folder } = await running(from, "sleep 1");
      from.jobs.close();
      await until(() => existsSync(join(folder, JOB_FILES.exit)), "the end", 5000);
      expect(files(folder)).toEqual([]);
    });

    it("leaves no file when the shim died while no daemon ran, with an end and without one", async () => {
      const first = jobsIn();
      const { folder } = await running(first, "sleep 60");
      const info = JSON.parse(readFileSync(join(folder, JOB_FILES.info), "utf8"));
      first.jobs.close();
      process.kill(info.shimPid, "SIGKILL");
      process.kill(-info.childPid, "SIGKILL");
      expect(files(folder)).toHaveLength(2);
      // One whose shim wrote its end, but could not remove the file.
      const ended = first.jobs.folder("ended");
      mkdirSync(join(ended, "script"), { recursive: true });
      writeFileSync(join(ended, "script", "x.sh"), "");
      writeJsonFile(join(ended, JOB_FILES.exit), { jobId: "ended", code: 0, signal: null, endedAt: 1 });
      const { jobs, reports } = jobsIn(first.data);
      await jobs.recover();
      await until(() => reports.length === 2, "both ends");
      expect([files(folder), files(ended)]).toEqual([[], []]);
    });
  });

  it("fails a start at once with the exit code and stderr of a shim that died before it answered", async () => {
    const reports: Array<{ jobId: string; event: JobEvent }> = [];
    const jobs = new Jobs({
      data: tempFolder(),
      shimCommand: async () => ["sh", "-c", "echo boom >&2; exit 4"],
      log: () => {},
      report: (jobId, event) => reports.push({ jobId, event }) > 0,
    });
    // Neither limit ever passes, so only the end of the shim itself can fail the start.
    holdTimers(SHIM_START_MS);
    holdTimers(SHIM_EXIT_WAIT_MS);
    await expect(jobs.start(J("dead"), sh("true"))).rejects.toThrow(
      "the job-shim did not start: it exited with code 4: boom",
    );
    expect(JSON.parse(readFileSync(join(jobs.folder("dead"), JOB_FILES.exit), "utf8"))).toMatchObject({
      code: null,
      error: "the job-shim did not start: it exited with code 4: boom",
    });
    expect(reports).toEqual([{ jobId: "dead", event: { kind: "exit", code: null, signal: null } }]);
  });

  it("answers why it cannot start, rather than exiting with no answer", async () => {
    const answerOf = async (folder: string, stdin: string) => {
      const shim = Bun.spawn([...selfCommand(), "job-shim", folder], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      await shim.stdin.write(stdin);
      await shim.stdin.end();
      const [out, code] = await Promise.all([new Response(shim.stdout).text(), shim.exited]);
      return { answer: JSON.parse(out) as unknown, code };
    };
    expect(await answerOf(tempFolder(), "")).toEqual({
      answer: { error: "the job-shim got no Job on stdin" },
      code: 0,
    });
    expect(await answerOf(tempFolder(), "{not json")).toMatchObject({
      answer: { error: expect.any(String) },
      code: 0,
    });
    // A folder that is gone: no spool, and no end to write there.
    const gone = join(tempFolder(), "gone");
    const spec: ShimSpec = { jobId: "gone", ...sh("true") };
    expect(await answerOf(gone, JSON.stringify(spec))).toMatchObject({
      answer: { error: expect.stringContaining("ENOENT") },
      code: 0,
    });
  });

  describe("the saved output of an op in the daemon that lost a part", () => {
    const GAP = "\nkitshn: A part of this output is missing here, because this machine could not save it.\n";
    const op = () => {
      const logs: string[] = [];
      const jobs = new Jobs({
        data: tempFolder(),
        shimCommand: async () => selfCommand(),
        log: (line) => logs.push(line),
        report: () => true,
      });
      const id = J("op");
      jobs.openSession(id);
      const file = join(jobs.folder(id), JOB_FILES.out);
      return {
        jobs,
        logs,
        says: (text: string) => jobs.spool(id, "stdout", new TextEncoder().encode(text)),
        full: (is: boolean) => chmodSync(file, is ? 0o400 : 0o600),
        ends: () => jobs.closeSession(id, { code: 0, signal: null }),
        read: () => jobs.output(id, { out: 0, err: 0 }, 1000),
      };
    };

    it("says so once where the part is missing, as soon as there is room", () => {
      const { says, full, ends, read, logs } = op();
      says("step 1\n");
      full(true);
      says("step 2\n");
      says("step 3\n");
      full(false);
      says("step 4\n");
      says("step 5\n");
      ends();
      expect(read()).toMatchObject({ out: `step 1\n${GAP}step 4\nstep 5\n`, err: "", done: true });
      expect(logs).toHaveLength(1);
    });

    it("also when nothing comes after it, and with no line where nothing is missing", () => {
      const lost = op();
      lost.says("step 1\n");
      lost.full(true);
      lost.says("the reason\n");
      lost.full(false);
      lost.ends();
      expect(lost.read()).toMatchObject({ out: `step 1\n${GAP}`, done: true });
      const whole = op();
      whole.says("step 1\n");
      whole.ends();
      expect(whole.read()).toMatchObject({ out: "step 1\n", done: true });
    });
  });

  /** Starts a real shim with no daemon, and waits for its `ready`. */
  async function readyShim(folder: string, spec: ShimSpec) {
    const shim = Bun.spawn([...selfCommand(), "job-shim", folder], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    onTestFinished(() => shim.kill());
    await shim.stdin.write(JSON.stringify(spec));
    await shim.stdin.end();
    const answer = shim.stdout.getReader();
    let line = "";
    while (!line.includes("\n")) {
      const read = await answer.read();
      if (read.done) break;
      line += new TextDecoder().decode(read.value);
    }
    expect(JSON.parse(line)).toEqual({ ready: true });
    return shim;
  }

  it("hands all the output to a daemon that connects after the program wrote it, and drains past the pipe grace", async () => {
    // A busy daemon connects late. Bun reads the pipe ahead of the shim, so the program writes all of its output and
    // ends first, and the shim then reads megabytes at once.
    const folder = tempFolder();
    const written = join(folder, "written");
    await readyShim(folder, { jobId: "late", ...sh(`head -c 2000000 /dev/zero; touch ${written}`) });
    await until(() => existsSync(written), "the end of the output", SHIM.waitMs);

    let size = 0;
    let release = () => {};
    const stalled = new Promise<void>((resolve) => (release = resolve));
    const sink: JobSink = {
      async output(bytes) {
        await stalled;
        size += bytes.byteLength;
      },
      exit() {},
      replaced() {},
    };
    const logs: string[] = [];
    const handle = new JobHandle(J("late"), folder, (text) => logs.push(text));
    handle.attach(sink);
    expect(await handle.connect()).toBe(true);
    // The client takes nothing for longer than the grace while the program has ended. A slower machine only makes
    // the wait longer, so it never makes the test pass or fail.
    setTimeout(release, PIPE_GRACE_MS * 1.5);
    expect(await handle.ended).toMatchObject({ code: 0 });
    expect(logs).toEqual([]);
    expect(size).toBe(2_000_000);
  });

  it("replays a saved exit while its Session is still draining output", async () => {
    const { jobs, reports } = jobsIn();
    const id = J("slow-read");
    const stall = Promise.withResolvers<void>();
    const handle = await jobs.start(id, sh("echo data; exit 4"), {
      output: () => stall.promise,
      exit() {},
      replaced() {},
    });
    try {
      await until(() => existsSync(join(handle.folder, JOB_FILES.exit)), "the shim exit", SHIM.waitMs);
      expect(jobs.get(id)).toBe(handle);
      jobs.flushReports();
      expect(reports).toEqual([
        { jobId: id, event: { kind: "start" } },
        { jobId: id, event: { kind: "exit", code: 4, signal: null } },
      ]);
      jobs.acknowledge(id);
      jobs.flushReports();
    } finally {
      stall.resolve();
    }
    await handle.ended;
    expect(reports).toHaveLength(2);
  });

  it("stays until the daemon handles exit, however long a slow Session stalls after exit.json", async () => {
    // K-641: on Windows a named pipe holds megabytes that the daemon has not read when the program ends. The shim
    // writes `exit` without closing and waits for the daemon to close the socket after handling `exit`.
    // 10 KiB fits in one frame so the program always finishes and writes `exit.json` while the first chunk is stalled,
    // proving deterministically on macOS and Linux that the shim stays alive past any 2 s grace.
    const folder = tempFolder();
    const shim = await readyShim(folder, { jobId: "slow-small", ...sh("head -c 10000 /dev/zero") });
    let size = 0;
    let aliveAfterStall = false;
    const seen: ShimExit[] = [];
    const handle = new JobHandle(J("slow-small"), folder, () => {});
    handle.attach({
      async output(bytes) {
        if (size === 0) {
          const deadline = Date.now() + 2000;
          while (!existsSync(join(folder, JOB_FILES.exit)) && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          expect(existsSync(join(folder, JOB_FILES.exit))).toBe(true);
          await new Promise((resolve) => setTimeout(resolve, 2500));
          aliveAfterStall = shim.exitCode === null;
        }
        size += bytes.byteLength;
      },
      exit: (end) => void seen.push(end),
      replaced() {},
    });
    expect(await handle.connect()).toBe(true);
    expect(await handle.ended).toMatchObject({ code: 0 });
    expect(aliveAfterStall).toBe(true);
    expect(size).toBe(10_000);
    expect(seen).toEqual([expect.objectContaining({ code: 0 })]);
    expect(seen[0]!.error).toBeUndefined();
    await shim.exited;
  });

  it("drains multi-megabyte output through a stalled Session with code 0 and no error", async () => {
    const folder = tempFolder();
    const shim = await readyShim(folder, { jobId: "slow", ...sh("head -c 3000000 /dev/zero") });
    let size = 0;
    let stalled = false;
    const seen: ShimExit[] = [];
    const handle = new JobHandle(J("slow"), folder, () => {});
    handle.attach({
      async output(bytes) {
        if (!stalled) {
          stalled = true;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        size += bytes.byteLength;
      },
      exit: (end) => void seen.push(end),
      replaced() {},
    });
    expect(await handle.connect()).toBe(true);
    expect(await handle.ended).toMatchObject({ code: 0 });
    expect(stalled).toBe(true);
    expect(size).toBe(3_000_000);
    expect(seen).toEqual([expect.objectContaining({ code: 0 })]);
    expect(seen[0]!.error).toBeUndefined();
    await shim.exited;
  });

  it("ends a Job a moment after its program, when a program that it left running holds the pipes", async () => {
    const { jobs } = jobsIn();
    const started = Date.now();
    const handle = await jobs.start(J("bg"), sh("sleep 5 & echo done"), collect().sink);
    expect(await handle.ended).toMatchObject({ code: 0 });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("follows a live shim that does not listen yet at the restart, instead of calling its Job lost", async () => {
    const { jobs, reports } = jobsIn();
    const folder = jobs.folder("busy");
    mkdirSync(folder, { recursive: true });
    // The shim of this Job is alive (its pid is this test), and its socket comes a moment after the restart.
    writeFileSync(
      join(folder, JOB_FILES.info),
      JSON.stringify({ v: 1, jobId: "busy", shimPid: process.pid, childPid: process.pid, startedAt: 1 }),
    );
    // As a real shim does, it writes the end before it sends it.
    const shim = createServer((socket) => {
      writeJsonFile(join(folder, JOB_FILES.exit), { jobId: "busy", code: 9, signal: null, endedAt: 2 });
      socket.end(wireFrame({ channel: "exit", stream: 0, code: 9, signal: null }));
    });
    onTestFinished(() => void shim.close());
    setTimeout(() => shim.listen(shimSocket(folder)), 100);
    await jobs.recover();
    await until(() => reports.length === 1, "the end of the Job");
    expect(reports).toEqual([{ jobId: "busy", event: { kind: "exit", code: 9, signal: null } }]);
  });

  it("ends a live Session with an error when the shim socket closes before exit, and the Job with exit.json", async () => {
    const folder = tempFolder();
    mkdirSync(folder, { recursive: true });
    // The shim wrote a clean end, but the stream broke before its `exit` frame: the Session may have missed output.
    writeJsonFile(join(folder, JOB_FILES.exit), { jobId: "cut", code: 0, signal: null, endedAt: 2 });
    const shim = createServer((socket) => {
      socket.write(wireFrame({ channel: "stdout", stream: 0, bytes: new TextEncoder().encode("part") }));
      socket.destroy();
    });
    onTestFinished(() => void shim.close());
    await new Promise<void>((resolve) => shim.listen(shimSocket(folder), resolve));
    const seen = collect();
    const handle = new JobHandle(J("cut"), folder, () => {});
    handle.attach(seen.sink);
    expect(await handle.connect()).toBe(true);
    expect(await handle.ended).toMatchObject({ code: 0, signal: null });
    expect(seen.exit()).toMatchObject({ code: null, error: expect.stringContaining("output stream ended") });
  });

  it("reports a start that failed while the daemon had no connection, once it has one", async () => {
    const { jobs, data, reports, connected } = jobsIn(tempFolder(), { value: false });
    await expect(jobs.start(J("nostart"), { ...sh(""), argv: ["/no/such/program"] })).rejects.toThrow();
    expect(reports).toEqual([]);
    connected.value = true;
    jobs.flushReports();
    expect(reports).toEqual([{ jobId: "nostart", event: { kind: "exit", code: null, signal: null } }]);
    // A restart keeps that end too, rather than dropping its folder.
    const after = jobsIn(data);
    await after.jobs.recover();
    expect(existsSync(jobs.folder("nostart"))).toBe(true);
  });

  it("keeps an end that kitshn did not hear on disk until the next connection", async () => {
    const { jobs, reports, connected } = jobsIn(tempFolder(), { value: false });
    const handle = await jobs.start(J("quiet"), sh("exit 0"));
    await handle.ended;
    expect(reports).toEqual([]);
    connected.value = true;
    jobs.flushReports();
    expect(reports).toEqual([{ jobId: "quiet", event: { kind: "exit", code: 0, signal: null } }]);
  });

  it("retains a sent exit across restart and pruning until the Worker acknowledges it", async () => {
    const clock = { now: Date.now() };
    const { jobs, data, reports } = jobsIn(tempFolder(), { value: true }, () => clock.now);
    const handle = await jobs.start(J("sent"), sh("exit 4"));
    await handle.ended;
    const exits = () => reports.filter((report) => report.event.kind === "exit");
    await until(() => exits().length === 1, "the exit report");
    jobs.flushReports();
    expect(exits()).toEqual([
      { jobId: "sent", event: { kind: "exit", code: 4, signal: null } },
      { jobId: "sent", event: { kind: "exit", code: 4, signal: null } },
    ]);
    clock.now += 8 * 86400_000;
    await jobs.prune();
    const second = jobsIn(data, { value: true }, () => clock.now);
    await second.jobs.recover();
    expect(second.reports).toEqual([exits()[0]]);
    second.jobs.acknowledge(J("sent"));
    second.jobs.flushReports();
    expect(second.reports).toHaveLength(1);
    await second.jobs.prune();
    expect(existsSync(jobs.folder("sent"))).toBe(false);
  });
});

describe("jobs.output", () => {
  it("pages the spool by byte offsets and never splits a character", () => {
    const { jobs } = jobsIn();
    const folder = jobs.folder("paged");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, JOB_FILES.info), "{}");
    writeFileSync(join(folder, JOB_FILES.out), "aé€b");
    writeFileSync(join(folder, JOB_FILES.err), "");
    // "a" is 1 byte, "é" 2, "€" 3: 4 bytes end inside the "€".
    const first = jobs.output(J("paged"), { out: 0, err: 0 }, 4);
    expect(first).toEqual({ out: "aé", err: "", next: { out: 3, err: 0 }, done: false });
    const rest = jobs.output(J("paged"), first.next, 100);
    expect(rest).toMatchObject({ out: "€b", next: { out: 7, err: 0 }, done: false });
    writeFileSync(join(folder, JOB_FILES.exit), JSON.stringify({ code: 0, signal: null, endedAt: 1 }));
    expect(jobs.output(J("paged"), rest.next, 100).done).toBe(true);
    expect(() => jobs.output(J("none"), { out: 0, err: 0 }, 1)).toThrow("has no output");
  });

  it("cuts a UTF-8 tail only inside a character", () => {
    const bytes = new TextEncoder().encode("x€");
    expect(utf8Prefix(bytes)).toBe(4);
    expect(utf8Prefix(bytes.subarray(0, 3))).toBe(1);
    expect(utf8Prefix(new TextEncoder().encode("abc"))).toBe(3);
  });
});
