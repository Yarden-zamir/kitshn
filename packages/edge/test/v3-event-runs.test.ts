// The run of a GitHub event through the production Worker: from the webhook to a Job that a person reads and stops, with
// machines that speak on `/connect`.
import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { OUTPUT_PIECE_BYTES, OUTPUT_PIECE_MS } from "../src/v3/kernel/connect.ts";
import { stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, made, op, person, wire } from "./worker.ts";
import { until } from "./wait.ts";

beforeEach(() => stubAccessCerts());

const SHA = "a".repeat(40);
type Lease = { readonly deliveryId: string; readonly attempt: number; readonly credentials: boolean };
type JobSeen = {
  readonly jobId: string;
  readonly placeId: string;
  readonly state: string;
  readonly summary: string;
  readonly exitCode: number | null;
  readonly execution: { readonly origin: string; readonly state: string };
};

/** An app with a repository, whose tags build on `runOn`. */
async function app(cardId: string, repoId: string, runOn: string[], files?: string[]) {
  await dev("/api/state");
  await runInDurableObject(kernel(), (_, state) =>
    putCard(
      state.storage.sql,
      card(cardId, {
        roomId: PRIVATE_ROOM_ID,
        capabilities: { repo: { repo: "ann/shop", repoId } },
      }),
    ),
  );
  await made(
    "subscriptions.create",
    {
      on: "github.tagged",
      where: { subject: cardId },
      runOn,
      handler: { kind: "command", run: "make release" },
      ...(files && { files }),
    },
    "subscriptionId",
  );
  const tag = (delivery: string) =>
    runInDurableObject(kernel(), (instance) =>
      instance.githubWebhook(delivery, {
        kind: "tagged",
        repoId,
        repo: "ann/shop",
        owner: "ann",
        tag: "v1",
        sha: SHA,
      }),
    );
  const jobs = async (email: string | null = null) =>
    ((await op("jobs.list", { cardId }, email)).data?.["jobs"] ?? []) as JobSeen[];
  return { tag, jobs };
}

type Machine = Awaited<ReturnType<typeof machine>>;
const claim = async (box: Machine) =>
  (await box.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"] as Lease | null;
const complete = async (box: Machine, { deliveryId, attempt }: Lease, code: number | null) =>
  (
    await box.op("deliveries.complete", {
      deliveryId,
      attempt,
      outcome: { _tag: "exited", code, signal: code === null ? "TERM" : null },
    })
  ).data?.["status"];

it("shows the run of a tag as a Job of the app, and only the end of its lease ends it", async () => {
  const box = await machine("run-box");
  const daemon = await box.daemon(V3_PROTOCOL);
  const { tag, jobs } = await app("run-app", "501", [box.id]);
  expect(await tag("run-1")).toMatchObject({ cards: 1, deliveries: 1 });
  expect(await daemon.until("deliveries.wake")).toBeDefined();
  const lease = (await claim(box))!;
  // The machine asks for the token of the repository, also without any keys.
  expect(lease.credentials).toBe(true);
  const [job] = await jobs();
  expect(job).toMatchObject({
    jobId: `${lease.deliveryId}_1`,
    placeId: box.id,
    state: "running",
    summary: "github.tagged",
    execution: { origin: "event" },
  });
  const report = (event: object) =>
    daemon.socket.send(JSON.stringify({ type: "job-report", jobId: job!.jobId, event }));
  report({ kind: "start" });
  report({ kind: "exit", code: 0, signal: null });
  await box.op("deliveries.heartbeat", { deliveryId: lease.deliveryId, attempt: 1 });
  expect(await jobs()).toMatchObject([{ state: "running" }]);
  expect(await complete(box, lease, 0)).toBe("ok");
  expect(await jobs()).toMatchObject([{ state: "succeeded", exitCode: 0 }]);
  // The report comes again after the next connection, and only now it is settled.
  report({ kind: "exit", code: 0, signal: null });
  expect(await daemon.until("job-ack")).toMatchObject({ jobId: job!.jobId });
  daemon.socket.close(1000);
});

it("plans the alarm for a heartbeat only when something can be due earlier", async () => {
  const box = await machine("beat-box");
  const daemon = await box.daemon(V3_PROTOCOL);
  const { tag } = await app("beat-app", "507", [box.id]);
  await tag("beat-1");
  await daemon.until("deliveries.wake");
  const { deliveryId } = (await claim(box))!;
  const planned = async (more: object) => {
    const spy = await runInDurableObject(kernel(), (instance) =>
      vi.spyOn(instance as unknown as { scheduleAlarm(due: number | null): Promise<void> }, "scheduleAlarm"),
    );
    const { data } = await box.op("deliveries.heartbeat", { deliveryId, attempt: 1, ...more });
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    return [data?.["status"], calls > 0];
  };
  expect(await planned({})).toEqual(["ok", false]);
  expect(await planned({ checkpoint: { step: 1 } })).toEqual(["ok", false]);
  // The check at GitHub changes, and the alarm sends that.
  expect(await planned({ gettingCode: true })).toEqual(["ok", true]);
  expect(await planned({ gettingCode: false })).toEqual(["ok", true]);
  // The end of the run can start the next one.
  expect(await planned({ attempt: 2 })).toEqual(["fenced", true]);
  daemon.socket.close(1000);
});

it("plans no alarm for a claim that changes nothing, and one for each that changed something", async () => {
  const box = await machine("idle-box");
  const other = await machine("idle-other");
  const daemon = await box.daemon(V3_PROTOCOL);
  const next = await other.daemon(V3_PROTOCOL);
  const { tag } = await app("idle-app", "508", [box.id]);
  const claims = async (by: Machine, pinnedRecipes = true) => {
    const spy = await runInDurableObject(kernel(), (instance) => {
      const kitshn = instance as unknown as {
        alarmBy: number;
        scheduleAlarm(due: number | null): Promise<void>;
      };
      // No alarm is near, so nothing covers what is new.
      kitshn.alarmBy = Infinity;
      return vi.spyOn(kitshn, "scheduleAlarm");
    });
    const { data } = await by.op("deliveries.claim", { pinnedRecipes });
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    return [data?.["delivery"] !== null, calls > 0];
  };
  expect(await claims(box)).toEqual([false, false]);
  await tag("idle-1");
  // The run waits for no machine yet, so this one looks at it, and it may not take it.
  expect(await claims(other)).toEqual([false, false]);
  expect(await claims(box)).toEqual([true, true]);
  expect(await claims(box)).toEqual([false, false]);
  // Without its recipes, a run can be due for another machine.
  expect(await claims(box, false)).toEqual([false, true]);
  expect(await claims(box, false)).toEqual([false, false]);
  // This claim starts nothing, but it ends the run, because its card builds nothing any more.
  await tag("idle-2");
  await runInDurableObject(kernel(), (_, { storage }) =>
    storage.sql
      .exec("DELETE FROM card_capabilities WHERE card_id='idle-app' AND capability='repo'")
      .toArray(),
  );
  expect(await claims(box)).toEqual([false, true]);
  const { data } = await op("deliveries.list", { cardId: "idle-app", state: "dead" });
  expect(data?.["deliveries"]).toHaveLength(1);
  daemon.socket.close(1000);
  next.socket.close(1000);
});

it("says in the log of a run that never started why it did not, also while its machine is away", async () => {
  const box = await machine("code-box");
  const daemon = await box.daemon(V3_PROTOCOL);
  const { tag, jobs } = await app("code-app", "504", [box.id]);
  await tag("code-1");
  const { deliveryId, attempt } = (await claim(box))!;
  const shown = "The fetch of the repository failed.";
  const outcome = { _tag: "not-started", reason: "git fetch failed: the disk of code-box is full", shown };
  await box.op("deliveries.complete", { deliveryId, attempt, outcome });
  const [job] = await jobs();
  expect(job).toMatchObject({ state: "canceled", summary: `github.tagged: it did not start. ${shown}` });
  daemon.socket.close(1000);
  const read = async (err: number) =>
    op("jobs.output", { cardId: "code-app", jobId: job!.jobId, from: { out: 0, err } }, null);
  const says = `kitshn: The program never started. ${shown}\n`;
  const { data } = await read(0);
  expect(data).toEqual({ out: "", err: says, next: { out: 0, err: says.length }, done: true });
  expect((await read(says.length)).data).toMatchObject({ err: "", done: true });
});

it("stops a run for whoever controls the app, also while its machine is away, and starts it nowhere else", async () => {
  const box = await machine("stop-box");
  const other = await machine("stop-other");
  const daemon = await box.daemon(V3_PROTOCOL);
  const next = await other.daemon(V3_PROTOCOL);
  const { tag, jobs } = await app("stop-app", "502", [box.id, other.id]);
  const eve = "eve-stop@example.com";
  const eveId = await person(eve);
  await wire("stop-app", eveId, "view");
  await tag("stop-1");
  const lease = (await claim(box))!;
  const jobId = `${lease.deliveryId}_1`;
  const stop = (email: string | null = null) => op("jobs.stop", { cardId: "stop-app", jobId }, email);
  expect(await jobs(eve)).toMatchObject([{ jobId, state: "running" }]);
  expect((await stop(eve)).error?.code).toBe("refused");
  await wire("stop-app", eveId, "control");
  const stopped = stop(eve);
  // The machine hears it at once, not only at its next heartbeat.
  const message = (await daemon.until("job-stop"))!;
  expect(message).toMatchObject({ jobId });
  daemon.socket.send(JSON.stringify({ type: "result", id: message["id"], ok: true, data: {} }));
  expect(await stopped).toMatchObject({ ok: true });
  expect(await jobs()).toMatchObject([{ state: "running", execution: { state: "stopping" } }]);
  expect(await claim(other)).toBeNull();
  expect(await complete(box, lease, null)).toBe("fenced");
  expect(await jobs()).toMatchObject([{ state: "canceled" }]);

  await tag("stop-2");
  const away = (await claim(box))!;
  daemon.socket.close(1000);
  await vi.waitFor(async () => {
    const live = await runInDurableObject(kernel(), (instance) => instance["machineStatus"](box.id as never));
    expect(live.online).toBe(false);
  });
  const awayId = `${away.deliveryId}_1`;
  expect(await op("jobs.stop", { cardId: "stop-app", jobId: awayId })).toMatchObject({ ok: true });
  expect(await claim(other)).toBeNull();
  const again = () => op("deliveries.replay", { deliveryId: away.deliveryId });
  expect((await again()).ok).toBe(false);
  // It comes back without the lease, so only its report of the process says that the run is over.
  const back = await box.daemon(V3_PROTOCOL);
  const exit = { kind: "exit", code: null, signal: "KILL" };
  back.socket.send(JSON.stringify({ type: "job-report", jobId: awayId, event: exit }));
  expect(await back.until("job-ack")).toMatchObject({ jobId: awayId });
  expect((await jobs()).find(({ jobId }) => jobId === awayId)?.state).toBe("canceled");
  expect(await again()).toMatchObject({ ok: true });
  back.socket.close(1000);
  next.socket.close(1000);
});

it("starts the newest run of a tag as soon as the machine of the older one says that it is gone", async () => {
  const box = await machine("tag-box");
  const daemon = await box.daemon(V3_PROTOCOL);
  const { tag } = await app("tag-app", "504", [box.id], ["*.dmg"]);
  const ends = {
    stopped: (lease: Lease) =>
      box.op("deliveries.stopped", { deliveryId: lease.deliveryId, attempt: lease.attempt }),
    // It comes back without its lease, so only the end of the process says it.
    report: async (lease: Lease) => {
      const event = { kind: "exit", code: null, signal: "KILL" };
      const jobId = `${lease.deliveryId}_1`;
      daemon.socket.send(JSON.stringify({ type: "job-report", jobId, event }));
    },
  };
  for (const [name, finish] of Object.entries(ends)) {
    await tag(`${name}-1`);
    const old = (await claim(box))!;
    await tag(`${name}-2`);
    expect(await claim(box)).toBeNull();
    const woken = daemon.messages.filter(({ type }) => type === "deliveries.wake").length;
    await finish(old);
    expect(await daemon.until("deliveries.wake", woken + 1), name).toBeDefined();
    const next = (await claim(box))!;
    expect(next.deliveryId).not.toBe(old.deliveryId);
    await complete(box, next, 1);
  }
  daemon.socket.close(1000);
});

it("wakes the next machine at once after exit 75, and ends the run when none is left", async () => {
  const box = await machine("next-box");
  const other = await machine("next-other");
  const daemon = await box.daemon(V3_PROTOCOL);
  const next = await other.daemon(V3_PROTOCOL);
  const { tag, jobs } = await app("next-app", "503", [box.id, other.id]);
  await tag("next-1");
  const lease = (await claim(box))!;
  const woken = next.messages.filter(({ type }) => type === "deliveries.wake").length;
  expect(await complete(box, lease, 75)).toBe("ok");
  expect(await next.until("deliveries.wake", woken + 1)).toBeDefined();
  expect(await claim(box)).toBeNull();
  const second = (await claim(other))!;
  expect(second).toMatchObject({ deliveryId: lease.deliveryId, attempt: 2 });
  expect(await complete(box, lease, 0)).toBe("fenced");
  expect(await complete(other, second, 75)).toBe("ok");
  const error =
    "No machine is left that can run it. next-box gave it back (exit 75). next-other gave it back (exit 75).";
  expect((await op("deliveries.list", {})).data?.["deliveries"]).toContainEqual(
    expect.objectContaining({ id: lease.deliveryId, state: "failed", error }),
  );
  expect(Object.fromEntries((await jobs()).map(({ placeId, state }) => [placeId, state]))).toEqual({
    [box.id]: "canceled",
    [other.id]: "canceled",
  });
  daemon.socket.close(1000);
  next.socket.close(1000);
});

describe("the output of a Job on a machine that answers late, in pieces or never", () => {
  type Read = { readonly id: string; readonly from: { out: number; err: number }; readonly maxBytes: number };
  type Page = { out: string; err: string; next: { out: number; err: number }; done: boolean };
  afterEach(() => vi.useRealTimers());

  /** A Job that runs on a machine. The time stands still, and `pass` moves it. */
  async function reader(name: string, repoId: string) {
    const box = await machine(`${name}-box`);
    const daemon = await box.daemon(V3_PROTOCOL);
    const { tag } = await app(`${name}-app`, repoId, [box.id]);
    await tag(`${name}-1`);
    const lease = (await claim(box))!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let count = 0;
    return {
      read: () =>
        op(
          "jobs.output",
          { cardId: `${name}-app`, jobId: `${lease.deliveryId}_1`, from: { out: 5, err: 2 } },
          null,
        ),
      asked: async () => {
        const all = () => daemon.messages.filter(({ type }) => type === "job-output");
        const read = await until(() => all()[count], "the read of the output");
        count++;
        return read as unknown as Read;
      },
      answer: ({ id }: Read, data: Page) =>
        daemon.socket.send(JSON.stringify({ type: "result", id, ok: true, data })),
      // The timers belong to the kernel.
      pass: (ms: number) => runInDurableObject(kernel(), () => void vi.advanceTimersByTime(ms)),
    };
  }
  const page = (out: string, at: number, done = false): Page => ({
    out,
    err: "",
    next: { out: at, err: 2 },
    done,
  });
  const silent = (name: string) =>
    `The machine ${name}-box did not answer within 30 seconds. You can try the same again.`;

  it("gives up after 30 seconds, and a late answer changes nothing for the next read", async () => {
    const { answer, asked, pass, read } = await reader("late", "511");
    const first = read();
    const lost = await asked();
    expect(lost).toMatchObject({ from: { out: 5, err: 2 }, maxBytes: OUTPUT_PIECE_BYTES });
    await pass(OUTPUT_PIECE_MS);
    expect((await first).error).toMatchObject({ code: "internal", message: silent("late") });
    const second = read();
    const again = await asked();
    answer(lost, page("old", 8));
    await pass(OUTPUT_PIECE_MS - 1);
    answer(again, page("new", 8));
    expect((await second).data).toEqual(page("new", 8));
  });

  it("goes on while pieces come, and gives what is there when the next one does not", async () => {
    const { answer, asked, pass, read } = await reader("piece", "512");
    const full = "x".repeat(OUTPUT_PIECE_BYTES);
    const slow = read();
    // Together they take longer than one may.
    for (const n of [0, 1]) {
      const piece = await asked();
      expect(piece.from).toEqual({ out: 5 + n * OUTPUT_PIECE_BYTES, err: 2 });
      await pass(OUTPUT_PIECE_MS - 1);
      answer(piece, page(full, 5 + (n + 1) * OUTPUT_PIECE_BYTES));
    }
    const end = 5 + 2 * OUTPUT_PIECE_BYTES;
    answer(await asked(), page("end", end + 3, true));
    expect((await slow).data).toEqual(page(`${full}${full}end`, end + 3, true));

    const cut = read();
    answer(await asked(), page(full, 5 + OUTPUT_PIECE_BYTES));
    await asked();
    await pass(OUTPUT_PIECE_MS);
    expect((await cut).data).toEqual(page(full, 5 + OUTPUT_PIECE_BYTES));
  });
});
