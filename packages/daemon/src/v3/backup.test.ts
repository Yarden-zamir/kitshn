import { spawnSync } from "node:child_process";
import { CardIssueSchema } from "@kitshn/core";
import { Schema } from "effect";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  BEFORE_TAG,
  type BackupEnv,
  type BackupHook,
  SWAP,
  UNSWAP,
  backup,
  finishRestores,
  markerIssues,
  restore,
  resumeQuiesced,
  startProxy,
} from "./backup.ts";
import type { Ran } from "./run.ts";
import type { Call } from "./testkit.ts";
import { fakeRunner, tempFolder } from "./testkit.ts";

const summary = (snapshot: string) =>
  `{"message_type":"status"}\n{"message_type":"summary","snapshot_id":"${snapshot}","total_bytes_processed":5000,"data_added":700}`;

/** Answers like restic, Docker and the hook commands; `extra` answers first. */
function resticRunner(extra: (command: string, call: Call) => Partial<Ran> | void = () => {}) {
  return fakeRunner((command, call) => {
    const special = extra(command, call);
    if (special) return special;
    if (command.endsWith(" cat config")) return { code: 10 };
    if (command.includes(" backup --json "))
      return { stdout: summary(command.includes("--tag live-") ? "snap-live" : "snap-run") };
    if (command.includes(`snapshots --json --tag ${BEFORE_TAG}`)) return { stdout: "[]" };
    if (command.includes("snapshots --json --tag run-")) return { stdout: '[{"id":"snap-old"}]' };
    if (command.endsWith(" snapshots --json")) return { stdout: '[{"tags":["run-r1"]},{"tags":["live-x"]}]' };
  });
}

function environment(runner: BackupEnv["runner"]) {
  const data = tempFolder();
  const proxies = { started: 0, stopped: 0 };
  let clock = 1000;
  const env: BackupEnv = {
    runner,
    data,
    now: () => (clock += 250),
    proxy: (repository, folder) => {
      proxies.started++;
      expect(repository).toBe("shop");
      return { socket: join(folder, "proxy.sock"), repository: "rest:fake", stop: () => proxies.stopped++ };
    },
  };
  return { env, data, proxies };
}

const job = { cardId: "shop", runId: "r1", password: "pw-secret", bucketBytes: 1000, prune: false };
const paths = [
  { name: "volume-shop_db", volume: "shop_db" },
  { name: "data", folder: "/srv/apps/shop/data" },
] as const;
const quiesce: BackupHook = { paths, quiesce: ["app", "pause"], resume: ["app", "resume"] };
const only = (commands: string[], ...words: string[]) =>
  commands.filter((command) => words.some((word) => command.includes(word)));

describe("backup engine: dump path", () => {
  it("runs the dump, then one pass, with no quiesce, and keeps the password off argv", async () => {
    const fake = resticRunner();
    const { env, proxies } = environment(fake.runner);
    const report = await backup(env, job, { ...quiesce, dump: ["app", "dump"] });
    expect(report).toEqual({
      snapshotId: "snap-run",
      sizeBytes: 5000,
      addedBytes: 700,
      mode: "dump",
      pauseMs: 0,
      paths: ["volume-shop_db", "data"],
      kept: ["r1"],
    });
    const commands = fake.commands();
    expect(only(commands, "app ", " init", " backup ")).toEqual([
      expect.stringContaining(" init"),
      "app dump",
      expect.stringContaining("--tag run-r1"),
    ]);
    expect(commands.some((command) => command.includes("pause"))).toBe(false);
    expect(commands.some((command) => command.includes("pw-secret"))).toBe(false);
    expect(fake.calls.find((call) => call.argv.includes("backup"))?.options?.env).toMatchObject({
      RESTIC_PASSWORD: "pw-secret",
      RESTIC_PACK_SIZE: "32",
    });
    expect(commands.find((command) => command.includes(" backup "))).toContain(
      "-v shop_db:/data/volume-shop_db:ro",
    );
    expect(commands.find((command) => command.includes(" backup "))).toContain("--network none");
    expect(proxies).toEqual({ started: 1, stopped: 1 });
  });

  it("waits at 8 GB of R2 and runs nothing (K-1818)", async () => {
    const fake = resticRunner();
    const { env, proxies } = environment(fake.runner);
    await expect(backup(env, { ...job, bucketBytes: 8 * 1000 ** 3 }, quiesce)).rejects.toThrow(
      "backups wait at 8 GB",
    );
    expect(fake.calls).toEqual([]);
    expect(proxies.started).toBe(0);
  });
});

describe("backup engine: two-pass fallback (K-1816)", () => {
  it("passes live, quiesces with a crash marker, passes again, resumes and forgets the live pass", async () => {
    let markerDuringQuiesce = false;
    let data = "";
    const fake = resticRunner((command) => {
      if (command === "app pause") markerDuringQuiesce = readdirSync(join(data, "quiesced")).length === 1;
    });
    const setup = environment(fake.runner);
    data = setup.data;
    const report = await backup(setup.env, job, quiesce);
    expect(report).toMatchObject({
      mode: "two-pass",
      snapshotId: "snap-run",
      addedBytes: 1400,
      pauseMs: 250,
    });
    expect(markerDuringQuiesce).toBe(true);
    expect(readdirSync(join(data, "quiesced"))).toEqual([]);
    expect(only(fake.commands(), "app ", " backup ", " forget snap")).toEqual([
      expect.stringContaining("--tag live-r1"),
      "app pause",
      expect.stringMatching(/--name kitshn-backup-\w+ .*--tag run-r1/),
      "app resume",
      expect.stringContaining("forget snap-live"),
    ]);
  });

  it("resumes and forgets the live pass when the quiesced pass fails", async () => {
    const fake = resticRunner((command) =>
      command.includes("--tag run-r1") ? { code: 1, stderr: "pack upload failed" } : undefined,
    );
    const { env, data } = environment(fake.runner);
    await expect(backup(env, job, quiesce)).rejects.toThrow(
      "runs on without it: restic backup failed (1): pack upload failed",
    );
    expect(fake.commands()).toContain("app resume");
    expect(fake.commands().some((command) => command.endsWith("forget snap-live"))).toBe(true);
    expect(readdirSync(join(data, "quiesced"))).toEqual([]);
  });

  it("keeps the crash marker when resume fails, and the next daemon start resumes", async () => {
    const fake = resticRunner((command) =>
      command === "app resume" ? { code: 1, stderr: "still paused" } : undefined,
    );
    const { env, data } = environment(fake.runner);
    await expect(backup(env, job, quiesce)).rejects.toThrow("still paused");
    expect(readdirSync(join(data, "quiesced"))).toHaveLength(1);
    const restart = fakeRunner();
    const logs: string[] = [];
    await resumeQuiesced({ ...env, runner: restart.runner }, (text) => logs.push(text));
    expect(restart.commands()).toEqual(["app resume"]);
    expect(readdirSync(join(data, "quiesced"))).toEqual([]);
    expect(logs[0]).toContain("resume of shop after a stop in the middle of a backup: done");
  });

  it("makes one live pass for a hook with neither dump nor quiesce", async () => {
    const fake = resticRunner();
    const { env } = environment(fake.runner);
    expect(await backup(env, job, { paths })).toMatchObject({ mode: "live", snapshotId: "snap-run" });
    await expect(backup(env, job, { paths, quiesce: ["x"] })).rejects.toThrow("needs resume");
  });
});

describe("backup engine: restore (K-1820)", () => {
  const hook: BackupHook = { ...quiesce, stop: ["app", "stop"], start: ["app", "start"] };
  const restoreJob = { cardId: "shop", runId: "r0", beforeRunId: "r2", password: "pw", paths: ["data"] };

  it("backs up the state of now, writes the run beside it, and swaps while the app is stopped", async () => {
    const fake = resticRunner();
    const { env, data } = environment(fake.runner);
    const outcome = await restore(env, restoreJob, hook);
    expect(outcome).toMatchObject({ ok: true, backup: { snapshotId: "snap-run", mode: "two-pass" } });
    const steps = only(
      fake.commands(),
      "app ",
      " restore ",
      "mkdir .kitshn-before",
      `--tag ${BEFORE_TAG}`,
    ).map((command) =>
      command.includes(" restore ")
        ? "restore"
        : command.includes("mkdir .kitshn-before")
          ? "swap"
          : command.includes(BEFORE_TAG)
            ? "before"
            : command,
    );
    // The live pass of the `before-restore` run carries no tag; only its quiesced pass stays.
    expect(steps).toEqual(["app pause", "before", "app resume", "restore", "app stop", "swap", "app start"]);
    const restored = fake.commands().find((command) => command.includes(" restore snap-old:/data/data"))!;
    expect(restored).toContain("-v /srv/apps/shop/data:/data/data ");
    expect(restored).not.toContain("volume-shop_db");
    expect(readdirSync(join(data, "restoring"))).toEqual([]);
  });

  it("puts the files of now back when the swap fails, and starts the app again", async () => {
    const fake = resticRunner((command) =>
      command.includes("mkdir .kitshn-before") ? { code: 1, stderr: "disk full" } : undefined,
    );
    const { env, data } = environment(fake.runner);
    const outcome = await restore(env, restoreJob, hook);
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toContain("the data of before stays: swap in data failed (1): disk full");
    expect(outcome.backup?.snapshotId).toBe("snap-run");
    const after = fake
      .commands()
      .slice(fake.commands().findIndex((command) => command.includes("mkdir .kitshn-before")) + 1);
    expect(
      after.map((command) =>
        command.includes("rmdir .kitshn-before")
          ? "unswap"
          : command.includes("rm -rf /s/.kitshn-restore")
            ? "clean"
            : command,
      ),
    ).toEqual(["app stop", "unswap", "clean", "app start"]);
    expect(readdirSync(join(data, "restoring"))).toEqual([]);
  });

  it("changes nothing for a path that the card does not have, or a run with no snapshot", async () => {
    const fake = resticRunner((command) => (command.includes("--tag run-r0") ? { stdout: "[]" } : undefined));
    const { env } = environment(fake.runner);
    expect(await restore(env, { ...restoreJob, paths: ["gone"] }, hook)).toEqual({
      ok: false,
      output: "The card has no path gone now, so kitshn changed nothing.",
    });
    expect(fake.calls).toEqual([]);
    const outcome = await restore(env, restoreJob, hook);
    expect(outcome.output).toContain("The backup run r0 has no snapshot in the repository.");
    expect(fake.commands().some((command) => command.startsWith("app "))).toBe(false);
  });

  it("finishes a restore that stopped while swapping at the next daemon start", async () => {
    const fake = resticRunner((command) =>
      command === "app start" ||
      command.includes("rmdir .kitshn-before") ||
      command.includes("mkdir .kitshn-before")
        ? { code: 1, stderr: "machine went away" }
        : undefined,
    );
    const { env, data } = environment(fake.runner);
    expect((await restore(env, restoreJob, hook)).ok).toBe(false);
    const [file] = readdirSync(join(data, "restoring"));
    expect(JSON.parse(readFileSync(join(data, "restoring", file!), "utf8"))).toMatchObject({
      phase: "swapping",
      cardId: "shop",
    });
    const restart = fakeRunner();
    const logs: string[] = [];
    await finishRestores({ ...env, runner: restart.runner }, (text) => logs.push(text));
    expect(
      restart
        .commands()
        .map((command) =>
          command.includes("rmdir .kitshn-before")
            ? "unswap"
            : command.includes(".kitshn-restore")
              ? "clean"
              : command,
        ),
    ).toEqual(["app stop", "unswap", "clean", "app start"]);
    expect(readdirSync(join(data, "restoring"))).toEqual([]);
    expect(logs).toEqual(["finished the restore of shop that stopped while swapping"]);
  });
});

it.each([
  ["empty", ""],
  ["half written", '{"cardId":"broken","ph'],
  ["null", "null"],
  ["something else", "{}"],
])(
  "a marker that is %s stops neither the start nor the other markers, and the log says what to do",
  async (_, text) => {
    const { runner, commands } = fakeRunner();
    const { env, data } = environment(runner);
    const markers = {
      quiesced: { cardId: "shop", resume: ["app", "resume"] },
      restoring: { cardId: "shop", phase: "swapping", paths: [], stop: null, start: ["app", "start"] },
    };
    for (const [folder, marker] of Object.entries(markers)) {
      mkdirSync(join(data, folder));
      writeFileSync(join(data, folder, "a.json"), text);
      writeFileSync(join(data, folder, "b.json"), JSON.stringify(marker));
      // The process ended before the rename.
      writeFileSync(join(data, folder, "c.json.1.tmp"), text);
    }
    const logs: string[] = [];
    await resumeQuiesced(env, (line) => logs.push(line));
    await finishRestores(env, (line) => logs.push(line));
    expect(commands()).toEqual(["app resume", "app start"]);
    expect(logs).toEqual([
      expect.stringMatching(/cannot read .*quiesced.a\.json.* can still be paused/),
      "resume of shop after a stop in the middle of a backup: done",
      expect.stringMatching(/cannot read .*restoring.a\.json.* Look at the data .*\.kitshn-before/),
      "finished the restore of shop that stopped while swapping",
    ]);
    // Health shows both until somebody deletes the files.
    const issues = markerIssues(data);
    expect(issues).toMatchObject([
      {
        kind: "machine_marker",
        severity: "critical",
        detail: expect.stringContaining("delete quiesced/a.json."),
      },
      {
        kind: "machine_marker",
        severity: "critical",
        detail: expect.stringContaining("delete restoring/a.json."),
      },
    ]);
    expect(new Set(issues.map(({ slotId }) => slotId)).size).toBe(2);
    for (const issue of issues) expect(Schema.is(CardIssueSchema)(issue)).toBe(true);
    rmSync(join(data, "quiesced", "a.json"));
    expect(markerIssues(data)).toEqual(issues.slice(1));
    writeFileSync(join(data, "quiesced", "a.json"), text);
    for (const folder of Object.keys(markers))
      expect(readdirSync(join(data, folder)).toSorted()).toEqual(["a.json", "c.json.1.tmp"]);
  },
);

describe("restore swap scripts", () => {
  it("swap moves the restored entries in and the old ones aside; unswap puts everything back", () => {
    const folder = tempFolder();
    writeFileSync(join(folder, "old.txt"), "old");
    writeFileSync(join(folder, ".hidden"), "h");
    mkdirSync(join(folder, ".kitshn-restore"));
    writeFileSync(join(folder, ".kitshn-restore", "new.txt"), "new");
    const sh = (script: string) =>
      spawnSync("sh", ["-c", script.replace("cd /s", `cd '${folder}'`)], { encoding: "utf8" });
    expect(sh(SWAP).status).toBe(0);
    expect(readdirSync(folder).sort()).toEqual([".kitshn-before", ".kitshn-moved-in", "new.txt"]);
    expect(readdirSync(join(folder, ".kitshn-before")).sort()).toEqual([".hidden", "old.txt"]);
    expect(sh(UNSWAP).status).toBe(0);
    expect(readdirSync(folder).sort()).toEqual([".hidden", "old.txt"]);
  });
});

describe("per-job proxy (K-1813)", () => {
  it("adds the machine's Access headers below a secret path, and refuses every other path", async () => {
    const seen: Array<{ path: string; id: string | null; body: number; length: string | null }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        seen.push({
          path: new URL(request.url).pathname,
          id: request.headers.get("cf-access-client-id"),
          body: (await request.arrayBuffer()).byteLength,
          length: request.headers.get("content-length"),
        });
        return new Response("pack", { headers: { "content-type": "application/octet-stream" } });
      },
    });
    onTestFinished(() => void upstream.stop(true));
    const folder = tempFolder();
    const proxy = startProxy(
      { server: `http://127.0.0.1:${upstream.port}`, clientId: "machine", clientSecret: "s" },
      "shop",
      folder,
    );
    onTestFinished(() => proxy.stop());
    const secret = proxy.repository.split(":/").at(-1)!.replaceAll("/", "");
    const pack = new Uint8Array(1024 * 1024);
    const answer = await fetch(`http://proxy/${secret}/data/abc`, {
      unix: proxy.socket,
      method: "POST",
      body: pack,
    });
    expect(await answer.text()).toBe("pack");
    expect(seen).toEqual([
      {
        path: "/connect/backups/shop/data/abc",
        id: "machine",
        body: pack.byteLength,
        length: String(pack.byteLength),
      },
    ]);
    expect((await fetch("http://proxy/other/config", { unix: proxy.socket })).status).toBe(403);
    proxy.stop();
    expect(existsSync(proxy.socket)).toBe(false);
  });
  it("passes the restic REST calls of the Worker route on as restic sends them (K-1813)", async () => {
    const seen: string[] = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        seen.push(
          // Bun's fetch asks for `*/*` by default; only the restic v2 list type counts.
          `${request.method} ${url.pathname}${url.search} v2=${request.headers.get("accept")?.includes("restic") === true} range=${request.headers.get("range")}`,
        );
        if (request.method === "HEAD") return new Response(null, { headers: { "content-length": "12" } });
        if (url.pathname.endsWith("/data/abc"))
          return new Response(Bun.gzipSync("pack"), { headers: { "content-encoding": "gzip" } });
        if (url.pathname.endsWith("/data/"))
          return Response.json([{ name: "b".repeat(64), size: 5 }], {
            headers: { "content-type": "application/vnd.x.restic.rest.v2" },
          });
        return new Response("bytes", { status: 206, headers: { "content-range": "bytes 7-11/12" } });
      },
    });
    onTestFinished(() => void upstream.stop(true));
    const proxy = startProxy(
      { server: `http://127.0.0.1:${upstream.port}`, clientId: "machine", clientSecret: "s" },
      "groceries",
      tempFolder(),
    );
    onTestFinished(() => proxy.stop());
    const secret = proxy.repository.split(":/").at(-1)!.replaceAll("/", "");
    const call = (method: string, path: string, headers: Record<string, string> = {}) =>
      fetch(`http://proxy/${secret}${path}`, { unix: proxy.socket, method, headers });

    expect((await call("POST", "/?create=true")).status).toBe(206);
    // restic reads the size of a file from the Content-Length of a HEAD answer.
    expect((await call("HEAD", "/config")).headers.get("content-length")).toBe("12");
    const pack = await call("GET", "/data/abc");
    expect(pack.headers.get("content-encoding")).toBeNull();
    expect(pack.headers.get("content-length")).toBe("4");
    expect(await pack.text()).toBe("pack");
    const list = await call("GET", "/data/", { accept: "application/vnd.x.restic.rest.v2" });
    expect(list.headers.get("content-type")).toBe("application/vnd.x.restic.rest.v2");
    expect(await list.json()).toEqual([{ name: "b".repeat(64), size: 5 }]);
    const part = await call("GET", "/config", { range: "bytes=7-11" });
    expect([part.status, part.headers.get("content-range"), await part.text()]).toEqual([
      206,
      "bytes 7-11/12",
      "bytes",
    ]);
    await call("DELETE", `/locks/${"e".repeat(64)}`);
    expect(seen).toEqual([
      "POST /connect/backups/groceries/?create=true v2=false range=null",
      "HEAD /connect/backups/groceries/config v2=false range=null",
      "GET /connect/backups/groceries/data/abc v2=false range=null",
      "GET /connect/backups/groceries/data/ v2=true range=null",
      "GET /connect/backups/groceries/config v2=false range=bytes=7-11",
      `DELETE /connect/backups/groceries/locks/${"e".repeat(64)} v2=false range=null`,
    ]);
  });
});
