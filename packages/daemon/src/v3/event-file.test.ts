import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type DeliveryHandler, DeliveryWorker, type HandlerRun, type Lease } from "./deliveries.ts";
import { commandHandler } from "./event-command.ts";
import { type EventFileOptions, copyName, eventFiles } from "./event-file.ts";
import type { MachineOps } from "./machine-ops.ts";
import { tempFolder, testJobs, until, noFunctions, noPublish } from "./testkit.ts";

const posix = process.platform !== "win32";
const text = (value: string) => new TextEncoder().encode(value);

const lease = (
  deliveryId: string,
  run: string,
  extra: { attempt?: number; name?: string; size?: number } = {},
) =>
  ({
    deliveryId,
    execution: { id: `${deliveryId}_${extra.attempt ?? 1}`, target: "machine", attempt: extra.attempt ?? 1 },
    attempt: extra.attempt ?? 1,
    leaseUntil: Date.now() + 120_000,
    event: {
      id: `e-${deliveryId}`,
      source: "kitshn",
      type: "site.uploaded",
      v: 1,
      subject: "inbox",
      time: 1,
      seq: 0,
      causationId: null,
      depth: 0,
      data: {
        uploadId: `u-${deliveryId}`,
        filename: extra.name ?? "scan.pdf",
        contentType: "application/pdf",
        sizeBytes: extra.size ?? 5,
      },
    },
    handler: { kind: "command", run },
    checkpoint: null,
    credentials: false,
    timeoutMs: 60_000,
  }) as unknown as Lease;

const DONE = { _tag: "exited", code: 0, signal: null };
const NOT_STARTED = { _tag: "not-started", reason: expect.any(String) };

type Answer = (path: string, request: Request) => Response | Promise<Response>;

/** A kitshn that serves files over HTTP and hands out `leases` once each. */
function world(leases: Lease[], answer: Answer, options: Partial<EventFileOptions> = {}) {
  const data = options.data ?? tempFolder();
  const requests: { path: string; headers: Headers }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({ path, headers: request.headers });
      return answer(path, request);
    },
  });
  onTestFinished(() => void server.stop(true));
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const queue = [...leases];
  const state = { heartbeat: "ok" as "ok" | "fenced" | "canceled" };
  const ops = (async (op: string, input: Record<string, unknown>) => {
    calls.push({ op, input });
    if (op === "deliveries.claim") return { delivery: queue.shift() ?? null };
    return { status: op === "deliveries.heartbeat" ? state.heartbeat : "ok" };
  }) as unknown as MachineOps;
  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  const files = eventFiles({
    data,
    identity: { server: `http://127.0.0.1:${server.port}`, clientId: "cid", clientSecret: "secret" },
    log,
    ...options,
  });
  const run = async (
    command: DeliveryHandler = commandHandler(
      testJobs().jobs,
      async () => Promise.reject(new Error("no repo")),
      noPublish,
      noFunctions,
    ),
  ) => {
    const worker = new DeliveryWorker({
      ops,
      files,
      handlers: { command, recipe: command },
      log,
      keepaliveMs: 20,
    });
    worker.wake();
    await worker.idle();
  };
  const folder = join(data, "event-files");
  return {
    data,
    requests,
    calls,
    logs,
    state,
    run,
    files,
    folder,
    cut: () => void server.stop(true),
    left: () => (existsSync(folder) ? readdirSync(folder) : []),
    outcomes: () =>
      calls.filter(({ op }) => op === "deliveries.complete").map(({ input }) => input["outcome"]),
  };
}

const hello: Answer = () => new Response(text("hello"));

/** A body that sends `first` and then stays open; `ended` settles when the reader goes away. */
function stalled(first: string) {
  let gone = () => {};
  const ended = new Promise<void>((resolve) => (gone = resolve));
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(text(first)),
    cancel: () => gone(),
  });
  return { response: new Response(body), ended };
}

describe("the file of an event", () => {
  it.skipIf(!posix)(
    "gives the command the file under its name, and the command can move it away",
    async () => {
      const kept = tempFolder();
      const kitshn = world(
        [lease("d1", `mv "$KITSHN_FILE" ${kept}/ && echo "$KITSHN_FILE" > ${kept}/path`)],
        hello,
      );
      await kitshn.run();
      expect(kitshn.outcomes()).toEqual([DONE]);
      expect(readFileSync(join(kept, "scan.pdf"), "utf8")).toBe("hello");
      const path = readFileSync(join(kept, "path"), "utf8").trim();
      expect(dirname(dirname(path))).toBe(kitshn.folder);
      expect(kitshn.left()).toEqual([]);
      // Its own service token opens the file of its own attempt. Nothing in the address does.
      expect(kitshn.requests.map(({ path: asked }) => asked)).toEqual(["/connect/deliveries/d1/1/file"]);
      expect(kitshn.requests[0]!.headers.get("cf-access-client-id")).toBe("cid");
      expect(kitshn.logs.join("\n")).not.toContain("scan.pdf");
    },
  );

  it.skipIf(!posix)(
    "keeps a name that tries to leave the folder or to run as text inside the folder",
    async () => {
      const kept = tempFolder();
      const name = "../../$(touch pwned).pdf";
      const kitshn = world(
        [
          lease("d1", `cd ${kept} && printf %s "$KITSHN_FILE" > path && cat "$KITSHN_FILE" > bytes`, {
            name,
          }),
        ],
        hello,
      );
      await kitshn.run();
      expect(kitshn.outcomes()).toEqual([DONE]);
      expect(readdirSync(kept).toSorted()).toEqual(["bytes", "path"]);
      expect(dirname(dirname(readFileSync(join(kept, "path"), "utf8")))).toBe(kitshn.folder);
      expect(readdirSync(kitshn.data)).toEqual(["event-files"]);
    },
  );

  it("keeps the copy private, and removes it before the run completes", async () => {
    const kitshn = world([lease("d1", "")], hello);
    let seen: HandlerRun["file"] = null;
    await kitshn.run(async ({ file }) => {
      seen = file;
      expect(readFileSync(file!, "utf8")).toBe("hello");
      if (posix) {
        expect(statSync(file!).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(file!)).mode & 0o777).toBe(0o700);
        expect(statSync(kitshn.folder).mode & 0o777).toBe(0o700);
      }
      return { _tag: "ack" };
    });
    // A check that fails inside the handler shows as a retry.
    expect(kitshn.outcomes()).toEqual([{ _tag: "ack" }]);
    expect(basename(seen!)).toBe("scan.pdf");
    expect(kitshn.left()).toEqual([]);
  });

  it("gives two files at once their own copies, and a second attempt the original bytes", async () => {
    const kitshn = world(
      [lease("d1", ""), lease("d2", ""), lease("d1", "", { attempt: 2 })],
      (path) => new Response(text(path.includes("/d1/") ? "first" : "other")),
    );
    const seen: string[] = [];
    let together = 0;
    await kitshn.run(async ({ lease: { deliveryId, attempt }, file }) => {
      together = Math.max(together, kitshn.left().length);
      seen.push(`${deliveryId} ${attempt} ${readFileSync(file!, "utf8")}`);
      writeFileSync(file!, "changed by the handler");
      await new Promise((resolve) => setTimeout(resolve, 30));
      return attempt === 1 && deliveryId === "d1" ? { _tag: "retry" } : { _tag: "ack" };
    });
    expect(seen.toSorted()).toEqual(["d1 1 first", "d1 2 first", "d2 1 other"]);
    expect(together).toBe(2);
    expect(kitshn.left()).toEqual([]);
  });

  it("stops the download of a run that it lost, and never starts the command", async () => {
    const { response, ended } = stalled("he");
    const kitshn = world([lease("d1", "")], () => response);
    let started = false;
    const run = kitshn.run(async () => {
      started = true;
      return { _tag: "ack" };
    });
    // The folder is there before the request. Only once a byte arrived can the server see that its reader goes away.
    const arrived = () => {
      const file = join(kitshn.folder, kitshn.left()[0] ?? "", "scan.pdf");
      return existsSync(file) && statSync(file).size === 2;
    };
    await until(arrived, "the first bytes");
    kitshn.state.heartbeat = "fenced";
    await run;
    await ended;
    expect(started).toBe(false);
    expect(kitshn.outcomes()).toEqual([]);
    expect(kitshn.left()).toEqual([]);
  });

  it("stops also before its request reached kitshn", async () => {
    const sent = Promise.withResolvers<void>();
    const late = (async (...of: Parameters<typeof fetch>) => {
      await sent.promise;
      return await fetch(...of);
    }) as typeof fetch;
    const kitshn = world([lease("d1", "")], () => stalled("he").response, { fetch: late });
    let started = false;
    const run = kitshn.run(async () => {
      started = true;
      return { _tag: "ack" };
    });
    await until(() => kitshn.left().length === 1, "the folder");
    kitshn.state.heartbeat = "fenced";
    const heard = () => kitshn.calls.filter(({ op }) => op === "deliveries.heartbeat").length;
    const before = heard();
    await until(() => heard() > before, "the refusal of the run");
    sent.resolve();
    await run;
    expect(started).toBe(false);
    expect(kitshn.outcomes()).toEqual([]);
    expect(kitshn.left()).toEqual([]);
  });

  it("asks once more after the download, so a run that was lost meanwhile never starts the command", async () => {
    const kitshn = world([lease("d1", "")], () => {
      kitshn.state.heartbeat = "canceled";
      return new Response(text("hello"));
    });
    let started = false;
    await kitshn.run(async () => {
      started = true;
      return { _tag: "ack" };
    });
    expect(started).toBe(false);
    expect(kitshn.outcomes()).toEqual([]);
    expect(kitshn.calls.at(-2)?.op).toBe("deliveries.stopped");
    expect(kitshn.left()).toEqual([]);
  });

  it("does not complete a run that kitshn ended as dropped", async () => {
    const kitshn = world([lease("d1", "")], () => {
      kitshn.state.heartbeat = "fenced";
      return new Response("The upload was deleted, so the run ended.", { status: 410 });
    });
    await kitshn.run(async () => ({ _tag: "ack" }));
    expect(kitshn.outcomes()).toEqual([]);
    expect(kitshn.left()).toEqual([]);
  });

  const broken: Record<string, Answer> = {
    "an answer that is no file": () => new Response("no", { status: 503 }),
    "a redirect": () => new Response(null, { status: 302, headers: { location: "/elsewhere" } }),
    "too few bytes": () => new Response(text("hell")),
    "too many bytes": () => new Response(text("hello!")),
  };
  for (const [what, answer] of Object.entries(broken))
    it(`retries after ${what}, with no command and no part of the file`, async () => {
      const kitshn = world([lease("d1", "")], answer);
      let started = false;
      await kitshn.run(async () => {
        started = true;
        return { _tag: "ack" };
      });
      expect(started).toBe(false);
      expect(kitshn.outcomes()).toEqual([NOT_STARTED]);
      expect(kitshn.requests).toHaveLength(1);
      expect(kitshn.left()).toEqual([]);
    });

  it("retries after a connection that breaks in the middle", async () => {
    const kitshn = world([lease("d1", "")], () => stalled("he").response);
    const run = kitshn.run(async () => ({ _tag: "ack" }));
    await until(
      () => kitshn.left().some((name) => readdirSync(join(kitshn.folder, name)).length > 0),
      "the first bytes",
    );
    kitshn.cut();
    await run;
    expect(kitshn.outcomes()).toEqual([NOT_STARTED]);
    expect(kitshn.left()).toEqual([]);
  });

  it("gives up a download that stalls", async () => {
    const kitshn = world([lease("d1", "")], () => stalled("he").response, { idleTimeoutMs: 50 });
    await kitshn.run(async () => ({ _tag: "ack" }));
    expect(kitshn.outcomes()).toEqual([NOT_STARTED]);
    expect(kitshn.left()).toEqual([]);
  });

  it("retries when it cannot write, and names no file in the log", async () => {
    const data = tempFolder();
    writeFileSync(join(data, "event-files"), "in the way");
    const kitshn = world([lease("d1", "")], hello, { data });
    await kitshn.run(async () => ({ _tag: "ack" }));
    expect(kitshn.outcomes()).toEqual([NOT_STARTED]);
    expect(kitshn.requests).toEqual([]);
    expect(kitshn.logs.join("\n")).toContain("EEXIST");
    expect(kitshn.logs.join("\n")).not.toContain("scan.pdf");
  });

  it.skipIf(!posix)(
    "removes the copy of a command that was killed or that took the rights of the folder",
    async () => {
      const kitshn = world(
        [
          { ...lease("d1", "sleep 30"), timeoutMs: 300 },
          lease("d2", 'chmod 000 "$(dirname "$KITSHN_FILE")"'),
        ],
        hello,
      );
      await kitshn.run();
      expect(kitshn.outcomes()).toHaveLength(2);
      expect(kitshn.left()).toEqual([]);
    },
  );

  it("removes at its start what a killed daemon left", async () => {
    const data = tempFolder();
    const old = join(data, "event-files", "f-old");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "scan.pdf"), "left");
    if (posix) chmodSync(old, 0o500);
    expect(world([], hello, { data }).left()).toEqual([]);
  });

  it("tries again to remove a copy that another process holds, and keeps the run of another delivery", async () => {
    const { rmSync } = await import("node:fs");
    let held = true;
    let tries = 0;
    const kitshn = world([], hello, {
      remove: (folder) => {
        tries++;
        if (held) throw Object.assign(new Error(`EBUSY: ${folder}/scan.pdf`), { code: "EBUSY" });
        rmSync(folder, { recursive: true });
      },
    });
    const signal = new AbortController().signal;
    const first = (await kitshn.files.take(lease("d1", ""), signal))!;
    await first.release();
    expect(tries).toBe(4);
    expect(kitshn.left()).toHaveLength(1);
    expect(kitshn.logs.join("\n")).toContain("EBUSY");
    expect(kitshn.logs.join("\n")).not.toContain("scan.pdf");
    held = false;
    const second = (await kitshn.files.take(lease("d2", ""), signal))!;
    const third = (await kitshn.files.take(lease("d3", ""), signal))!;
    expect(kitshn.left()).toHaveLength(2);
    expect(readFileSync(second.path, "utf8")).toBe("hello");
    await Promise.all([second.release(), third.release()]);
    expect(kitshn.left()).toEqual([]);
  });

  it("removes a copy that stayed by itself once nothing holds it, and then stops trying", async () => {
    const { rmSync } = await import("node:fs");
    let held = true;
    let tries = 0;
    const data = tempFolder();
    // One copy of a killed daemon, and one of a run that ends while the file is held.
    mkdirSync(join(data, "event-files", "f-old"), { recursive: true });
    const kitshn = world([], hello, {
      data,
      sweepMs: 20,
      remove: (folder) => {
        tries++;
        if (held) throw Object.assign(new Error("held"), { code: "EBUSY" });
        rmSync(folder, { recursive: true });
      },
    });
    const signal = new AbortController().signal;
    const running = (await kitshn.files.take(lease("d1", ""), signal))!;
    const ended = (await kitshn.files.take(lease("d2", ""), signal))!;
    await ended.release();
    expect(kitshn.left()).toHaveLength(3);
    held = false;
    await until(() => kitshn.left().length === 1, "the copies to go");
    expect(readFileSync(running.path, "utf8")).toBe("hello");
    const before = tries;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(tries).toBe(before);
    await running.release();
    expect(kitshn.left()).toEqual([]);
  });

  it("makes a safe name of every name of a visitor", () => {
    expect(
      [
        "scan.pdf",
        "../../etc/passwd",
        "..\\..\\boot.ini",
        ".bashrc",
        "$(rm -rf ~).txt",
        '%PATH%&"x".bat',
        "NUL.txt",
        "com1",
        "a.",
        "..",
        "",
      ].map(copyName),
    ).toEqual([
      "scan.pdf",
      "passwd",
      "boot.ini",
      "bashrc",
      "__rm_-rf___.txt",
      "_PATH___x_.bat",
      "_NUL.txt",
      "_com1",
      "_a",
      "file",
      "file",
    ]);
  });
});
