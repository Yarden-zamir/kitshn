// A machine connects again before kitshn sees the end of its old connection. Nothing that waits there gets an answer any
// more: a read goes out again, and all else says that nobody confirmed it.
import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID, type CardId } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machineOps } from "../../daemon/src/v3/driver-contracts.ts";
import { CONNECT_PING, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { getJob, putCard, putJob } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type ConnectBridge, SILENT_MS } from "../src/v3/kernel/connect.ts";
import { stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, op } from "./worker.ts";

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

type Sent = { readonly type: string; readonly id: string; readonly op?: string; readonly jobId?: string };
const CALLS = ["job-start", "job-stop", "job-output", "stats", "op"];

/** A machine with a Compose app and a running Job. `connect` opens a new connection and leaves the old one open. */
async function world(name: string) {
  await dev("/api/state");
  const box = await machine(`${name}-box`);
  const app = `${name}-app`;
  const jobId = `${name}-job`;
  await runInDurableObject(kernel(), (_, { storage }) => {
    putCard(
      storage.sql,
      card(app, {
        roomId: PRIVATE_ROOM_ID,
        placeId: box.id,
        capabilities: { workload: { driver: "compose" } },
      }),
    );
    putJob(storage.sql, {
      id: jobId,
      placeId: box.id,
      cardId: box.id,
      kind: "exec.run",
      caller: "somebody",
      state: "running",
      progress: null,
      summary: "make",
      createdAt: Date.now(),
    });
  });
  const ops = ["compose.restart", "compose.logs"] as const;
  const connect = async () => {
    const daemon = await box.daemon(V3_PROTOCOL);
    const plugins = [
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: ops.map((each) => ({ name: each, mode: machineOps[each].mode, level: machineOps[each].level })),
      },
    ];
    daemon.socket.send(JSON.stringify({ type: "status", version: "3.0.0", os: "linux", plugins }));
    await daemon.until("grants");
    const calls = () => daemon.messages.filter(({ type }) => CALLS.includes(type)) as unknown as Sent[];
    /** The next call that kitshn sends here. */
    const asked = async (count = 1) => {
      for (let i = 0; i < 200 && calls().length < count; i++) await scheduler.wait(10);
      return calls()[count - 1]!;
    };
    const answer = ({ id }: Sent, data: unknown) =>
      daemon.socket.send(JSON.stringify({ type: "result", id, ok: true, data }));
    return { ...daemon, asked, answer, calls };
  };
  const job = (id: string) => runInDurableObject(kernel(), (_, { storage }) => getJob(storage.sql, id));
  return { app, box, connect, job, jobId };
}

describe("a machine that connects again while calls wait", () => {
  it("gets a read of a log again on the new connection", async () => {
    const { box, connect, jobId } = await world("again-read");
    const old = await connect();
    const read = op("jobs.output", { cardId: box.id, jobId, from: { out: 0, err: 0 } }, null);
    expect(await old.asked()).toMatchObject({ type: "job-output", jobId });
    const next = await connect();
    const page = { out: "hi", err: "", next: { out: 2, err: 0 }, done: true };
    next.answer(await next.asked(), page);
    expect(await read).toMatchObject({ ok: true, data: page });
    expect(next.calls()).toHaveLength(1);
  });

  it("does not get a stop again: kitshn says at once that nobody confirmed it", async () => {
    const { box, connect, job, jobId } = await world("again-stop");
    const old = await connect();
    const stop = op("jobs.stop", { cardId: box.id, jobId }, null);
    expect(await old.asked()).toMatchObject({ type: "job-stop", jobId });
    const next = await connect();
    expect((await stop).error).toMatchObject({
      unconfirmed: true,
      message: `The machine ${box.id} connected again before it answered. Nobody knows whether the stop of Job ${jobId} happened. Look at that Job before you try again.`,
    });
    await scheduler.wait(50);
    expect(next.calls()).toEqual([]);
    // Whoever wants it once more sends it again, and the machine hears it. So does a third one.
    for (const count of [1, 2]) {
      const again = op("jobs.stop", { cardId: box.id, jobId }, null);
      next.answer(await next.asked(count), {});
      expect(await again).toMatchObject({ ok: true });
      expect(next.calls()).toHaveLength(count);
    }
    expect(await job(jobId)).toMatchObject({ state: "running", progress: { stopped: true } });
  });

  it("takes an answer only from the connection that got the call", async () => {
    const { box, connect, jobId } = await world("again-late");
    const old = await connect();
    const stop = op("jobs.stop", { cardId: box.id, jobId }, null);
    const sent = await old.asked();
    const next = await connect();
    expect((await stop).error).toMatchObject({ unconfirmed: true });
    next.answer(sent, {});
    const read = op("jobs.output", { cardId: box.id, jobId, from: { out: 0, err: 0 } }, null);
    const page = { out: "hi", err: "", next: { out: 2, err: 0 }, done: true };
    next.answer(await next.asked(), page);
    expect(await read).toMatchObject({ ok: true, data: page });
  });

  it("says that the same command continues a release", async () => {
    const { app, box, connect } = await world("again-release");
    const old = await connect();
    const step = runInDurableObject(kernel(), (instance) => {
      const bridge = (instance as unknown as { bridge(): ConnectBridge }).bridge();
      const caller = { leafId: "ann", verifier: "person", externalId: "ann@example.com" } as never;
      return bridge
        .call(box.id as CardId, { op: "site.take", cardId: app as CardId, caller, input: {} })
        .catch((error: Error) => error.message);
    });
    await old.asked();
    await connect();
    expect(await step).toBe(
      `The machine ${box.id} connected again before it answered. Nobody knows whether site.take happened. Run the same command again: it continues the release.`,
    );
  });

  it("gets no operation again that changes an app, and its Job says so", async () => {
    const { app, connect } = await world("again-op");
    const old = await connect();
    const restart = op("compose.restart", { cardId: app }, null);
    expect(await old.asked()).toMatchObject({ type: "op", op: "compose.restart" });
    const next = await connect();
    const message = `The machine again-op-box connected again before it answered. Nobody knows whether compose.restart happened. Look at ${app} before you try again.`;
    expect((await restart).error).toEqual({ code: "internal", message, unconfirmed: true });
    // Logs change nothing, so they move on.
    const logs = op("compose.logs", { cardId: app }, null);
    await next.asked();
    const last = await connect();
    last.answer(await last.asked(), { lines: [] });
    expect((await logs).error).toBeUndefined();
    expect([next.calls().length, last.calls().length]).toEqual([1, 1]);
  });

  it("does not start a Job again, and the Job stays open for the report of the machine", async () => {
    const { box, connect, job } = await world("again-start");
    const old = await connect();
    const start = op("exec.run", { cardId: box.id, argv: ["make"], detach: true }, null);
    const { jobId } = await old.asked();
    const next = await connect();
    expect((await start).error).toMatchObject({
      unconfirmed: true,
      message: `The machine did not confirm Job ${jobId}. Check jobs.get before retrying.`,
    });
    expect(next.calls()).toEqual([]);
    expect(await job(jobId!)).toMatchObject({ state: "queued", progress: { unconfirmed: true } });
    next.socket.send(
      JSON.stringify({ type: "job-report", jobId, event: { kind: "exit", code: 0, signal: null } }),
    );
    await next.until("job-ack");
    expect(await job(jobId!)).toMatchObject({ state: "succeeded" });
  });

  it("ends what waits at once also after a silence, in which every new call is refused", async () => {
    const { box, connect, jobId } = await world("again-silent");
    const old = await connect();
    old.socket.send(CONNECT_PING);
    await old.until("pong");
    const stop = op("jobs.stop", { cardId: box.id, jobId }, null);
    const read = op("jobs.output", { cardId: box.id, jobId, from: { out: 0, err: 0 } }, null);
    await old.asked(2);
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + 2 * SILENT_MS + 1000);
    const refused = await op("jobs.output", { cardId: box.id, jobId, from: { out: 0, err: 0 } }, null);
    expect(refused.error).toMatchObject({ code: "offline" });
    expect(old.calls()).toHaveLength(2);
    // It wakes up on a new connection. The old one never closes.
    const next = await connect();
    expect((await stop).error).toMatchObject({ unconfirmed: true });
    const page = { out: "hi", err: "", next: { out: 2, err: 0 }, done: true };
    next.answer(await next.asked(), page);
    expect(await read).toMatchObject({ ok: true, data: page });
    expect(next.calls()).toHaveLength(1);
  });

  it("ends a read when the new connection goes too, and a late close of the old one ends nothing", async () => {
    const { box, connect, jobId } = await world("again-gone");
    const old = await connect();
    const read = () => op("jobs.output", { cardId: box.id, jobId, from: { out: 0, err: 0 } }, null);
    const first = read();
    await old.asked();
    const next = await connect();
    await next.asked();
    old.socket.close(1000);
    await scheduler.wait(50);
    next.socket.close(1000);
    expect((await first).error?.message).toBe(
      `The machine ${box.id} disconnected before it answered. You can try the same again.`,
    );
  });
});
