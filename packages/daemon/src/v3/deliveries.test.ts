import { NO_RECIPE_RUNTIME } from "@kitshn/core";
import type { CardId, JobId } from "@kitshn/core/client";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type DeliveryHandler, DeliveryWorker, type Lease } from "./deliveries.ts";
import { commandHandler } from "./event-command.ts";
import { type Checkouts, NoCode } from "./event-checkout.ts";
import type { EventFiles } from "./event-file.ts";
import { type MachineOps, OpRefused, machineOps } from "./machine-ops.ts";
import { SHIM, holdTimers, tempFolder, testJobs, noFunctions, noPublish } from "./testkit.ts";

const lease = (deliveryId: string, run: string, extra: Partial<Lease> = {}): Lease =>
  ({
    deliveryId,
    execution: {
      id: `${deliveryId}_1`,
      target: "machine",
      attempt: 1,
      log: "jobs.output",
      owner: "mac",
      authority: "owner",
      revision: null,
      commandId: null,
      parentExecutionId: null,
      origin: "event",
      state: "running",
      startedAt: 1,
      endedAt: null,
    },
    attempt: 1,
    leaseUntil: Date.now() + 120_000,
    event: {
      id: "e1",
      source: "kitshn",
      type: "job.ended",
      v: 1,
      subject: "c1",
      time: 1,
      seq: 0,
      causationId: null,
      depth: 0,
      data: {},
    },
    handler: { kind: "command", run },
    checkpoint: null,
    credentials: false,
    timeoutMs: 60_000,
    ...extra,
  }) as unknown as Lease;

type Answer = (input: Record<string, unknown>) => unknown;

/** A kitshn that hands out `leases` once each, answers the rest from `answers`, and records each call in order. */
function fakeOps(leases: Lease[], answers: Partial<Record<string, Answer>> = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const queue = [...leases];
  const defaults: Record<string, Answer> = {
    "deliveries.claim": () => ({ delivery: queue.shift() ?? null }),
    "deliveries.heartbeat": () => ({ status: "ok" }),
    "deliveries.credentials": () => ({ secrets: { API_KEY: "s3cret" }, secretKeys: ["API_KEY"], repo: null }),
    "deliveries.stopped": () => ({ status: "ok" }),
    "deliveries.complete": () => ({ status: "ok" }),
  };
  const ops = (async (op: string, input: Record<string, unknown>) => {
    calls.push({ op, input });
    const answer = answers[op] ?? defaults[op];
    if (answer === undefined) throw new Error(`unexpected ${op}`);
    return answer(input);
  }) as unknown as MachineOps;
  return { ops, calls, callsOf: (name: string) => calls.filter((call) => call.op === name) };
}

const noCheckout: Checkouts = async () => {
  throw new Error("no repo in this test");
};
const noFiles: EventFiles = { take: async () => null };
const noRecipe: DeliveryHandler = async () => ({ _tag: "term", reason: "no recipe in this test" });
/** A handler that runs until its signal aborts, then answers `ack` (which a killed run never reports). */
const untilKilled: DeliveryHandler = ({ signal }) =>
  new Promise((resolve) => signal.addEventListener("abort", () => resolve({ _tag: "ack" })));
const unreachable = () => {
  throw new TypeError("fetch failed");
};

async function eventually(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("delivery worker", () => {
  it.skipIf(process.platform === "win32")(
    "runs a command as the Job of its attempt, keeps its output with the keys masked, and reports its exit",
    async () => {
      const folder = tempFolder();
      const out = join(folder, "env");
      const { ops, callsOf } = fakeOps([
        lease(
          "d1",
          `echo "key $API_KEY"; printf '%s %s %s' "$API_KEY" "$KITSHN_DELIVERY_ID" "$KITSHN_ATTEMPT" > ${out}`,
          {
            credentials: true,
          },
        ),
        lease("d2", "exit 3"),
      ]);
      const logs: string[] = [];
      const { jobs, reports } = testJobs();
      const worker = new DeliveryWorker({
        ops,
        files: noFiles,
        handlers: { command: commandHandler(jobs, noCheckout, noPublish, noFunctions), recipe: noRecipe },
        log: (text) => logs.push(text),
      });
      worker.wake();
      await worker.idle();
      expect(callsOf("deliveries.complete").map((call) => call.input)).toEqual(
        expect.arrayContaining([
          { deliveryId: "d1", attempt: 1, outcome: { _tag: "exited", code: 0, signal: null } },
          { deliveryId: "d2", attempt: 1, outcome: { _tag: "exited", code: 3, signal: null } },
        ]),
      );
      expect(readFileSync(out, "utf8")).toBe("s3cret d1 1");
      expect(logs.join("\n")).not.toContain("s3cret");
      expect(jobs.output("d1_1" as JobId, { out: 0, err: 0 }, 1000).out).toBe("key [secret]\n");
      expect(reports).toContainEqual({ jobId: "d2_1", event: { kind: "exit", code: 3, signal: null } });
    },
    SHIM.timeout,
  );

  it("sends what the run printed with its end, and nothing for a run that somebody stopped", async () => {
    const said = { log: "make: failed", notes: [] };
    const leases = [lease("d1", "x"), lease("d2", "x")];
    const { ops, callsOf } = fakeOps(leases, {
      "deliveries.heartbeat": ({ deliveryId }) => ({ status: deliveryId === "d2" ? "canceled" : "ok" }),
    });
    const command: DeliveryHandler = async (run) => {
      run.printed(said);
      await run.heartbeat();
      return { _tag: "exited", code: 2, signal: null };
    };
    const handlers = { command, recipe: noRecipe };
    const worker = new DeliveryWorker({ ops, files: noFiles, handlers, log: () => {} });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.complete").map(({ input }) => input)).toEqual([
      { deliveryId: "d1", attempt: 1, outcome: { _tag: "exited", code: 2, signal: null }, printed: said },
    ]);
    expect(callsOf("deliveries.stopped")).toHaveLength(1);
  });

  it("holds a place for each claim, and claims nothing while the daemon replaces itself", async () => {
    const { ops, callsOf } = fakeOps([lease("d1", "x")]);
    let updating = true;
    const held: (string | null)[] = [];
    let ended = 0;
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: async () => ({ _tag: "ack" }), recipe: noRecipe },
      log: () => {},
      openRun: () =>
        updating ? null : { started: (jobId) => void held.push(jobId), ended: () => void ended++ },
    });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.claim")).toEqual([]);
    updating = false;
    worker.wake();
    await eventually(() => callsOf("deliveries.complete").length === 1);
    await worker.idle();
    expect(held).toEqual(["d1_1"]);
    expect(ended).toBe(callsOf("deliveries.claim").length);
    worker.stop();
  });

  for (const status of ["fenced", "canceled"] as const)
    it.skipIf(process.platform === "win32")(
      `kills the process group at once on ${status} and never completes`,
      async () => {
        const folder = tempFolder();
        const pidFile = join(folder, "pid");
        const started = () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "";
        // A grandchild in the background: only a kill of the whole group ends it.
        const { ops, callsOf } = fakeOps([lease("d1", `sleep 30 & echo $! > ${pidFile}; wait`)], {
          // Only once the grandchild runs, so a slow shell start never races the kill.
          "deliveries.heartbeat": () => ({ status: started() ? status : "ok" }),
        });
        const worker = new DeliveryWorker({
          ops,
          files: noFiles,
          handlers: {
            command: commandHandler(testJobs().jobs, noCheckout, noPublish, noFunctions),
            recipe: noRecipe,
          },
          log: () => {},
          keepaliveMs: 50,
        });
        worker.wake();
        await eventually(started);
        await worker.idle();
        const grandchild = Number(readFileSync(pidFile, "utf8").trim());
        await eventually(() => {
          try {
            process.kill(grandchild, 0);
            return false;
          } catch {
            return true;
          }
        });
        expect(callsOf("deliveries.complete")).toEqual([]);
        expect(callsOf("deliveries.stopped").map((call) => call.input)).toEqual(
          status === "canceled" ? [{ deliveryId: "d1", attempt: 1 }] : [],
        );
        // A loaded machine (the whole check runs at once) can take seconds to start a shell.
      },
      30_000,
    );

  it("kills a run whose heartbeats reach kitshn for no whole lease, and never completes it", async () => {
    const keepalive = holdTimers(20);
    const leaseEnd = holdTimers(150);
    const now = Date.now();
    const { ops, callsOf } = fakeOps([lease("d1", "x")], { "deliveries.heartbeat": unreachable });
    const logs: string[] = [];
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: untilKilled, recipe: noRecipe },
      log: (text) => logs.push(text),
      keepaliveMs: 20,
      leaseMs: 150,
      now: () => now,
    });
    worker.wake();
    await eventually(() => leaseEnd.armed() === 1 && keepalive.armed() === 1);
    keepalive.fire();
    await eventually(() => logs.some((line) => line.includes("no heartbeat, the next one tries again")));
    leaseEnd.fire();
    await worker.idle();
    expect(callsOf("deliveries.heartbeat")).toHaveLength(1);
    expect(callsOf("deliveries.complete")).toEqual([]);
    expect(logs.some((line) => line.includes("no heartbeat reached kitshn"))).toBe(true);
  });

  it("runs a function as a command when it builds a commit, and any other function as before", async () => {
    const revision = "a".repeat(40);
    const handler = { kind: "recipe", repo: "shop" as CardId, export: "x", revision } as const;
    const of = (id: string, type: string) => {
      const { event, execution } = lease(id, "x");
      return lease(id, "x", {
        handler,
        event: { ...event, type } as Lease["event"],
        execution: { ...execution, revision },
      });
    };
    const { ops } = fakeOps([of("d1", "github.pushed"), of("d2", "job.ended")]);
    const ran: string[] = [];
    const as =
      (kind: string): DeliveryHandler =>
      async (run) => (ran.push(`${kind} ${run.lease.event.type}`), { _tag: "ack" });
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: as("command"), recipe: as("recipe") },
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    expect(ran.toSorted()).toEqual(["command github.pushed", "recipe job.ended"]);
  });

  it("gives a build back without its keys on a machine that has no Bun and no Node", async () => {
    const revision = "a".repeat(40);
    const { event, execution } = lease("d1", "x");
    const build = lease("d1", "x", {
      handler: { kind: "recipe", repo: "shop" as CardId, export: "build", revision },
      event: { ...event, type: "github.tagged" } as Lease["event"],
      execution: { ...execution, revision },
      credentials: true,
    });
    const { ops, callsOf } = fakeOps([build]);
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      canRunRecipes: () => false,
      handlers: { command: noRecipe, recipe: noRecipe },
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.credentials")).toEqual([]);
    expect(callsOf("deliveries.complete").map((call) => call.input["outcome"])).toEqual([
      { _tag: "not-started", reason: NO_RECIPE_RUNTIME },
    ]);
  });

  it("stops the time of a command when it ended, and asks for the token of a release only then", async () => {
    const access = { fullName: "acme/shop", token: "fake-token-that-writes-the-release", expiresAt: "x" };
    const { ops, callsOf } = fakeOps([lease("d1", "x", { timeoutMs: 30 })], {
      "deliveries.credentials": () => ({ secrets: {}, secretKeys: [], repo: access }),
    });
    const publishes: DeliveryHandler = async ({ commandEnded, releaseToken, signal }) => {
      expect(callsOf("deliveries.credentials")).toEqual([]);
      commandEnded();
      expect(await releaseToken()).toEqual(access);
      await new Promise((resolve) => setTimeout(resolve, 90));
      return { _tag: "exited", code: signal.aborted ? null : 0, signal: null };
    };
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: publishes, recipe: noRecipe },
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.credentials").map((call) => call.input)).toEqual([
      { deliveryId: "d1", attempt: 1, release: true },
    ]);
    expect(callsOf("deliveries.complete").map((call) => call.input["outcome"])).toEqual([
      { _tag: "exited", code: 0, signal: null },
    ]);
  });

  it("tells kitshn once that it gets the code and once that it has it, and why it got none", async () => {
    const { ops, callsOf } = fakeOps([lease("d1", "x")]);
    const command: DeliveryHandler = async (run) => {
      run.gettingCode(true);
      run.gettingCode(true);
      await run.heartbeat();
      run.gettingCode(false);
      await run.heartbeat();
      await run.heartbeat();
      throw new NoCode("git fetch failed: /home/ann is full", "The fetch of the repository failed.");
    };
    const worker = new DeliveryWorker({
      ops,
      handlers: { command, recipe: noRecipe },
      files: noFiles,
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    const told = callsOf("deliveries.heartbeat").flatMap(({ input }) => input["gettingCode"] ?? []);
    expect(new Set(told)).toEqual(new Set([true, false]));
    expect(told.at(-1)).toBe(false);
    expect(callsOf("deliveries.heartbeat").at(-1)!.input).not.toHaveProperty("gettingCode");
    expect(callsOf("deliveries.complete")[0]!.input["outcome"]).toEqual({
      _tag: "not-started",
      reason: "git fetch failed: /home/ann is full",
      shown: "The fetch of the repository failed.",
    });
  });

  it("kills a run past its timeoutMs and completes it with retry", async () => {
    const { ops, callsOf } = fakeOps([lease("d1", "x", { timeoutMs: 30 })]);
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: untilKilled, recipe: noRecipe },
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.complete").map((call) => call.input["outcome"])).toEqual([{ _tag: "retry" }]);
  });

  it("heartbeats every running lease on an accept before it claims again", async () => {
    const { ops, calls } = fakeOps([lease("d1", "x")]);
    let release = () => {};
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: {
        command: () => new Promise((resolve) => (release = () => resolve({ _tag: "ack" }))),
        recipe: noRecipe,
      },
      log: () => {},
    });
    worker.wake();
    await eventually(() => calls.filter((call) => call.op === "deliveries.claim").length === 2);
    const before = calls.length;
    worker.accepted();
    await eventually(() => calls.length >= before + 2);
    expect(calls.slice(before, before + 2).map((call) => call.op)).toEqual([
      "deliveries.heartbeat",
      "deliveries.claim",
    ]);
    release();
    await worker.idle();
  });

  it("terms a delivery whose credentials kitshn refuses, and retries one that kitshn did not answer", async () => {
    const refused = () => {
      throw new OpRefused(
        "deliveries.credentials: the subscriber holds no Wire to the vault card",
        "refused",
        403,
      );
    };
    const { ops, callsOf } = fakeOps([lease("d1", "x", { credentials: true })], {
      "deliveries.credentials": refused,
    });
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: untilKilled, recipe: noRecipe },
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.complete").map((call) => call.input["outcome"])).toEqual([
      { _tag: "term", reason: "deliveries.credentials: the subscriber holds no Wire to the vault card" },
    ]);

    const down = fakeOps([lease("d2", "x", { credentials: true })], {
      "deliveries.credentials": unreachable,
    });
    const again = new DeliveryWorker({
      ops: down.ops,
      files: noFiles,
      handlers: { command: untilKilled, recipe: noRecipe },
      log: () => {},
    });
    again.wake();
    await again.idle();
    expect(down.callsOf("deliveries.complete").map((call) => call.input["outcome"])).toEqual([
      { _tag: "not-started", reason: "fetch failed" },
    ]);
  });

  it("sends a checkpoint again when its heartbeat did not reach kitshn", async () => {
    let first = true;
    const { ops, callsOf } = fakeOps([lease("d1", "x")], {
      "deliveries.heartbeat": () => {
        if (first) {
          first = false;
          throw new TypeError("fetch failed");
        }
        return { status: "ok" };
      },
    });
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: {
        command: async ({ heartbeat }) => {
          await heartbeat({ step: 1 }).catch(() => "lost");
          await heartbeat();
          return { _tag: "ack" };
        },
        recipe: noRecipe,
      },
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.heartbeat").map((call) => call.input["checkpoint"])).toEqual([
      { step: 1 },
      { step: 1 },
    ]);
    // kitshn kept it, so the end carries none.
    expect(callsOf("deliveries.complete")[0]!.input).not.toHaveProperty("checkpoint");
  });

  it("claims again after a short wait when a claim does not reach kitshn", async () => {
    let failed = false;
    const queue = [lease("d1", "x")];
    const { ops, callsOf } = fakeOps([], {
      "deliveries.claim": () => {
        if (!failed) {
          failed = true;
          throw new TypeError("fetch failed");
        }
        return { delivery: queue.shift() ?? null };
      },
    });
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: async () => ({ _tag: "ack" }), recipe: noRecipe },
      log: () => {},
      claimRetryMs: [10],
    });
    worker.wake();
    await eventually(() => callsOf("deliveries.complete").length === 1);
    await worker.idle();
    expect(callsOf("deliveries.complete")[0]!.input).toMatchObject({ deliveryId: "d1" });
  });

  it("gives back a run of an event that it does not know, before it asks for anything, and goes on with the rest", async () => {
    const strange = (id: string, handler?: object) => {
      const { event } = lease(id, "x");
      return lease(id, "x", {
        credentials: true,
        event: { ...event, type: "github.starred" } as never,
        ...(handler && { handler: handler as never }),
      });
    };
    const recipe = { kind: "recipe", repo: "shop", export: "x", revision: "a".repeat(40) };
    const { ops, calls, callsOf } = fakeOps([strange("d1"), strange("d2", recipe), lease("d3", "x")]);
    // Over the real client, because it reads each answer by the contract.
    const fetcher = (async (url: URL, init: RequestInit) => {
      const data: unknown = await ops(
        url.pathname.slice("/op/".length) as never,
        JSON.parse(init.body as string) as never,
      );
      return Response.json({ ok: true, data });
    }) as unknown as typeof fetch;
    const logs: string[] = [];
    const ran: string[] = [];
    const run: DeliveryHandler = async ({ lease: { deliveryId } }) => (ran.push(deliveryId), { _tag: "ack" });
    const worker = new DeliveryWorker({
      ops: machineOps({ server: "https://kit.example", clientId: "c", clientSecret: "s" }, fetcher),
      files: noFiles,
      handlers: { command: run, recipe: run },
      log: (text) => logs.push(text),
    });
    worker.wake();
    await worker.idle();
    expect(logs).toEqual([]);
    expect(ran).toEqual(["d3"]);
    const why = "this kitshn is too old for github.starred";
    const outcome = { _tag: "exited", code: 75, signal: null, why };
    expect(callsOf("deliveries.complete").map((call) => call.input)).toEqual(
      expect.arrayContaining([
        { deliveryId: "d1", attempt: 1, outcome },
        { deliveryId: "d2", attempt: 1, outcome },
        { deliveryId: "d3", attempt: 1, outcome: { _tag: "ack" } },
      ]),
    );
    expect(calls.map((call) => call.op)).not.toContain("deliveries.credentials");
  });

  it("claims with pinnedRecipes matching whether this machine has a recipe runtime", async () => {
    let available = false;
    const { ops, callsOf } = fakeOps([]);
    const worker = new DeliveryWorker({
      ops,
      files: noFiles,
      handlers: { command: async () => ({ _tag: "ack" }), recipe: noRecipe },
      canRunRecipes: () => available,
      log: () => {},
    });
    worker.wake();
    await worker.idle();
    available = true;
    worker.wake();
    await worker.idle();
    expect(callsOf("deliveries.claim").map((call) => call.input)).toEqual([
      { pinnedRecipes: false },
      { pinnedRecipes: true },
    ]);
  });
});
