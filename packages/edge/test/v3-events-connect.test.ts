import { runInDurableObject } from "cloudflare:test";
import { NO_RECIPE_RUNTIME, checkK105 } from "@kitshn/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_PING, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { SILENT_MS } from "../src/v3/kernel/connect.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { writeDevices } from "../src/v3/kernel/parity.ts";
import { stubAccessCerts } from "./access.ts";
import { machine, opThrough } from "./machine.ts";
import { dev, kernel } from "./worker.ts";

/** The `events` push and `deliveries.wake` of `/connect` (protocol 4.3), through the production Worker. */

beforeEach(() => stubAccessCerts());

/** An op of the owner (the localhost dev identity). */
const op = (name: string, input: unknown) => opThrough(dev, name, input);

const login = (placeId: string, offline: boolean) => ({
  on: "place.login",
  where: { subject: placeId },
  runOn: placeId,
  handler: { kind: "command", run: "echo hi" },
  ...(offline ? { offline: true } : {}),
});

describe("events on /connect", () => {
  it("pushes events again after each change and Pause, and wakes it for a due delivery", async () => {
    const box = await machine("events-box");
    const created = await op("subscriptions.create", login(box.id, true));
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const subscriptionId = created.data?.["subscriptionId"];
    const daemon = await box.daemon(V3_PROTOCOL);
    const trigger = { subscriptionId, on: "place.login", subjects: [box.id], run: "echo hi", maxAttempts: 4 };
    expect(await daemon.until("events")).toMatchObject({ subscribed: ["place.login"], triggers: [trigger] });
    // A Pause halts every delivery, offline ones too; the Resume gives them back.
    expect((await op("pause.set", { paused: true })).ok).toBe(true);
    expect(await daemon.until("events", 2)).toMatchObject({ subscribed: ["place.login"], triggers: [] });
    expect((await op("pause.set", { paused: false })).ok).toBe(true);
    expect(await daemon.until("events", 3)).toMatchObject({ triggers: [trigger] });
    expect((await op("subscriptions.delete", { subscriptionId })).ok).toBe(true);
    expect(await daemon.until("events", 4)).toMatchObject({ subscribed: [], triggers: [] });

    // A publish that writes a delivery for this machine wakes its daemon, which claims it.
    expect((await op("subscriptions.create", login(box.id, false))).ok).toBe(true);
    const published = await box.op("events.publish", {
      type: "place.login",
      subject: box.id,
      id: "boot-1-login",
      data: { placeId: box.id, bootId: "boot-1" },
    });
    expect(published.data).toMatchObject({ deliveries: 1 });
    expect(await daemon.until("deliveries.wake")).toEqual({ type: "deliveries.wake" });
    daemon.socket.close(1000);
  });

  it("records pinnedRecipes: false on the daemon socket, wakes a peer to take over, and stops single-machine deliveries with NO_RECIPE_RUNTIME", async () => {
    const first = await machine("recipe-a");
    const second = await machine("recipe-b");
    await runInDurableObject(kernel(), (_, state) => {
      putCard(
        state.storage.sql,
        card("recipe-repo", {
          capabilities: {
            repo: { name: "recipe-repo", capabilities: { repo: { repo: "org/app", repoId: "1" } } },
          },
        }),
      );
    });
    const d1 = await first.daemon(V3_PROTOCOL);
    const d2 = await second.daemon(V3_PROTOCOL);
    const handler = { kind: "recipe", repo: "recipe-repo", export: "onLogin", revision: "a".repeat(40) };
    const created = await op("subscriptions.create", {
      on: "place.login",
      where: { subject: first.id },
      runOn: [first.id, second.id],
      handler,
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const published = await first.op("events.publish", {
      type: "place.login",
      subject: first.id,
      id: "recipe-failover-1",
      data: { placeId: first.id, bootId: "boot-1" },
    });
    expect(published.data).toMatchObject({ deliveries: 1 });
    expect(await d1.until("deliveries.wake")).toEqual({ type: "deliveries.wake" });
    expect(await d2.until("deliveries.wake")).toEqual({ type: "deliveries.wake" });

    // Race order: second claims before first has reported pinnedRecipes: false, so second initially yields.
    expect((await second.op("deliveries.claim", { pinnedRecipes: true })).data).toEqual({ delivery: null });
    // First reports pinnedRecipes: false; edge stores it on first's socket attachment and re-wakes second.
    expect((await first.op("deliveries.claim", { pinnedRecipes: false })).data).toEqual({ delivery: null });
    expect(await d2.until("deliveries.wake", 2)).toEqual({ type: "deliveries.wake" });
    const leased = (await second.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"] as {
      deliveryId: string;
      attempt: number;
      handler: { kind: string; export: string };
    } | null;
    expect(leased).toMatchObject({ handler: { kind: "recipe", export: "onLogin" } });
    expect(
      (
        await second.op("deliveries.complete", {
          deliveryId: leased!.deliveryId,
          attempt: leased!.attempt,
          outcome: { _tag: "ack" },
        })
      ).ok,
    ).toBe(true);

    // Single-machine runOn with no runtime stops dead with NO_RECIPE_RUNTIME instead of stranding pending.
    const solo = await op("subscriptions.create", {
      on: "place.wake",
      where: { subject: first.id },
      runOn: first.id,
      handler,
    });
    expect(solo.ok, JSON.stringify(solo)).toBe(true);
    const soloSubId = solo.data?.["subscriptionId"] as string;
    const wakePub = await first.op("events.publish", {
      type: "place.wake",
      subject: first.id,
      id: "recipe-solo-1",
      data: { placeId: first.id, sleptMs: 1000 },
    });
    expect(wakePub.data).toMatchObject({ deliveries: 1 });
    expect((await first.op("deliveries.claim", { pinnedRecipes: false })).data).toEqual({ delivery: null });
    const listed = await op("deliveries.list", { subscriptionId: soloSubId, state: "dead" });
    expect(listed.data?.["deliveries"]).toMatchObject([
      { event: { id: "recipe-solo-1" }, error: NO_RECIPE_RUNTIME },
    ]);

    d1.socket.close(1000);
    d2.socket.close(1000);
  });
});

describe("a machine that falls silent with its connection open", () => {
  /** How far the clock of kitshn is ahead. The time of a ping is always the real one. */
  let ahead = 0;
  beforeEach(() => {
    ahead = 0;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
  });
  afterEach(() => vi.restoreAllMocks());

  type Daemon = Awaited<ReturnType<Awaited<ReturnType<typeof machine>>["daemon"]>>;
  const ping = async (daemon: Daemon) => {
    const before = daemon.messages.filter(({ type }) => type === "pong").length;
    daemon.socket.send(CONNECT_PING);
    expect(await daemon.until("pong", before + 1)).toBeDefined();
  };
  /** What a daemon says when it connects. */
  const status = (daemon: Daemon) =>
    daemon.socket.send(
      JSON.stringify({
        type: "status",
        version: "dev",
        os: "darwin arm64",
        plugins: [],
        generation: crypto.randomUUID(),
      }),
    );
  /** What it says once a minute. */
  const report = (daemon: Daemon) =>
    daemon.socket.send(
      JSON.stringify({ type: "session-health", sample: { observedAt: Date.now(), state: "ready" } }),
    );
  const agent = async (id: string) => {
    const { connections } = (await (await dev("/api/state")).json()) as {
      connections: Record<string, { agent: string; lastSeen: number | null }>;
    };
    return connections[id]!;
  };
  const wakes = (daemon: Daemon) => daemon.messages.filter(({ type }) => type === "deliveries.wake").length;
  const claim = async (of: Awaited<ReturnType<typeof machine>>) =>
    (await of.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"] as {
      deliveryId: string;
    } | null;

  /** Two machines for one subscription, `first` before `second`, and a run for them. */
  async function two(name: string) {
    const [first, second] = [await machine(`${name}-a`), await machine(`${name}-b`)];
    const daemons = [await first.daemon(V3_PROTOCOL), await second.daemon(V3_PROTOCOL)] as const;
    for (const daemon of daemons) {
      status(daemon);
      await ping(daemon);
    }
    const made = await op("subscriptions.create", {
      ...login(second.id, false),
      runOn: [first.id, second.id],
    });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const runs = () =>
      second.op("events.publish", {
        type: "place.login",
        subject: second.id,
        id: `${name}-login`,
        data: { placeId: second.id, bootId: "boot-1" },
      });
    return { first, second, daemons, runs };
  }

  it("keeps its turn for a moment, and then the next machine hears of the run and gets it", async () => {
    const { first, second, daemons, runs } = await two("quiet");
    const [asleep, free] = daemons;
    ahead = SILENT_MS - 15_000;
    expect(await runs()).toMatchObject({ data: { deliveries: 1 } });
    expect(await free.until("deliveries.wake")).toBeDefined();
    expect(await claim(second)).toBeNull();
    expect((await agent(first.id)).agent).toBe("connected");

    ahead = SILENT_MS + 5000;
    const before = wakes(free);
    report(free);
    expect(await free.until("deliveries.wake", before + 1)).toBeDefined();
    const away = await agent(first.id);
    expect(away.agent).toBe("disconnected");
    // The time of its last ping.
    expect(Math.abs(away.lastSeen! - (Date.now() - ahead))).toBeLessThan(SILENT_MS);
    // Both ask at the same moment, because the first one wakes up. Only one gets it.
    const got = await Promise.all([claim(second), claim(first)]);
    expect(got.filter((each) => each !== null)).toHaveLength(1);
    expect([await claim(first), await claim(second)]).toEqual([null, null]);

    // It speaks again on the same connection.
    report(asleep);
    await expect.poll(async () => (await agent(first.id)).agent).toBe("connected");
    for (const daemon of daemons) daemon.socket.close(1000);
  });

  it("gives the run to the next machine at once when the first one was silent before", async () => {
    const { second, daemons, runs } = await two("long");
    ahead = 60 * 60_000;
    report(daemons[1]);
    await expect.poll(async () => (await agent(second.id)).agent).toBe("connected");
    expect(await runs()).toMatchObject({ data: { deliveries: 1 } });
    expect(await claim(second)).not.toBeNull();
    for (const daemon of daemons) daemon.socket.close(1000);
  });

  it("tells the next machine at once when the first one closes its connection", async () => {
    const { second, daemons, runs } = await two("closes");
    await runs();
    expect(await daemons[1].until("deliveries.wake")).toBeDefined();
    expect(await claim(second)).toBeNull();
    const before = wakes(daemons[1]);
    daemons[0].socket.close(1000);
    expect(await daemons[1].until("deliveries.wake", before + 1)).toBeDefined();
    expect(await claim(second)).not.toBeNull();
    daemons[1].socket.close(1000);
  });

  it("takes no machine for silent that it knows no time of, or that is too old", async () => {
    const [unknown, old] = [await machine("unknown-time"), await machine("old-ping")];
    const daemons = [await unknown.daemon(V3_PROTOCOL), await old.daemon("4.7.0")] as const;
    await ping(daemons[1]);
    ahead = 60 * 60_000;
    expect((await agent(unknown.id)).agent).toBe("connected");
    expect((await agent(old.id)).agent).toBe("legacy");
    for (const daemon of daemons) daemon.socket.close(1000);
  });

  it("refuses a script on a silent machine because it is offline, also when it is too old for one", async () => {
    const box = await machine("old-script");
    const daemon = await box.daemon("4.23.0");
    status(daemon);
    await ping(daemon);
    const run = () => op("exec.run", { cardId: box.id, script: { text: "ls" }, detach: true });
    expect(await run()).toMatchObject({ ok: false, error: { code: "invalid" } });
    ahead = SILENT_MS + 5000;
    expect(await run()).toMatchObject({ ok: false, error: { code: "offline" } });
    daemon.socket.close(1000);
  });

  it("waits for the reports of a machine while it knows no ping of it", async () => {
    const box = await machine("no-ping");
    const daemon = await box.daemon(V3_PROTOCOL);
    status(daemon);
    await expect.poll(async () => (await agent(box.id)).lastSeen).not.toBeNull();
    ahead = 2 * SILENT_MS - 10_000;
    expect((await agent(box.id)).agent).toBe("connected");
    ahead = 2 * SILENT_MS + 10_000;
    expect((await agent(box.id)).agent).toBe("disconnected");
    daemon.socket.close(1000);
  });

  /** The object of kitshn itself. */
  // oxlint-disable-next-line typescript/no-explicit-any
  const inside = <T>(work: (instance: any) => T | Promise<T>) =>
    runInDurableObject(kernel(), (instance) => work(instance));
  const silent = { online: false, silent: true, version: null, os: null };
  const statusOf = (id: string) => inside((instance) => instance.machineStatus(id));

  it("notices the next silence of a machine that only pinged in between", async () => {
    const { first, second, daemons, runs } = await two("nap");
    const [asleep, free] = daemons;
    ahead = SILENT_MS + 5000;
    report(free);
    await expect.poll(() => statusOf(first.id)).toEqual(silent);
    // It wakes for a moment: a ping, and no report before it sleeps again.
    ahead = 0;
    await ping(asleep);
    expect((await agent(first.id)).agent).toBe("connected");
    await runs();
    expect(await free.until("deliveries.wake")).toBeDefined();
    expect(await claim(second)).toBeNull();
    const before = wakes(free);
    ahead = 3 * SILENT_MS;
    report(free);
    expect(await free.until("deliveries.wake", before + 1)).toBeDefined();
    expect(await claim(second)).not.toBeNull();
    for (const daemon of daemons) daemon.socket.close(1000);
  });

  it("tells an open map that a machine is back that somebody saw as offline, with no other machine", async () => {
    const box = await machine("solo");
    const daemon = await box.daemon(V3_PROTOCOL);
    status(daemon);
    await ping(daemon);
    const told: unknown[] = [];
    const calls = await inside((instance) => {
      const publish = instance.publish.bind(instance);
      vi.spyOn(instance, "publish").mockImplementation((all: unknown) => {
        for (const { event } of all as { event: { type: string; placeId?: string; status?: unknown } }[])
          if (event.placeId === box.id && event.type === "place.status") told.push(event.status);
        return publish(all);
      });
      return {
        came: vi.spyOn(instance, "machineCameOnline"),
        fell: vi.spyOn(instance, "machineFellSilent"),
        left: vi.spyOn(instance, "machineWentOffline"),
        runs: vi.spyOn(instance, "scheduleDeps"),
      };
    });
    ahead = 10 * 60_000;
    // Several people open the map. One silence is one change.
    for (let reader = 0; reader < 3; reader++) expect((await agent(box.id)).agent).toBe("disconnected");
    await expect.poll(() => told).toEqual([null]);
    expect(calls.fell).toHaveBeenCalledTimes(1);
    report(daemon);
    await expect.poll(async () => (await agent(box.id)).agent).toBe("connected");
    expect(told).toEqual([null, expect.objectContaining({ version: "dev" })]);
    // Its commands and hooks go on. A `wake` Action runs only on a new connection, and only a close can push "offline".
    expect(calls.came.mock.calls).toEqual([[box.id, false, undefined]]);
    expect(calls.runs).not.toHaveBeenCalled();
    expect(calls.left).not.toHaveBeenCalled();
    const again = await box.daemon(V3_PROTOCOL);
    // It counts once it reported itself.
    expect(calls.came).toHaveBeenCalledTimes(1);
    status(again);
    await expect.poll(() => calls.came.mock.calls.at(-1)).toEqual([box.id, true, []]);
    expect(calls.runs).toHaveBeenCalled();
    for (const { socket } of [daemon, again]) socket.close(1000);
  });

  it("pushes nothing for a machine that connected again and then fell silent", async () => {
    const box = await machine("push");
    const first = await box.daemon(V3_PROTOCOL);
    first.socket.close(1000);
    await expect.poll(async () => (await agent(box.id)).agent).toBe("disconnected");
    const daemon = await box.daemon(V3_PROTOCOL);
    status(daemon);
    await ping(daemon);
    // An owner has a phone, or there would be nobody to tell.
    await runInDurableObject(kernel(), (_, { storage: { sql } }) => {
      const top = checkK105(loadGraph(sql), Date.now());
      const phone = { endpoint: "https://push.example.com/phone", keys: { p256dh: "p", auth: "a" } };
      if (top.ok) writeDevices(sql, top.owners[0]!, [{ id: "phone", ...phone, label: null, createdAt: 1 }]);
    });
    const deliver = await inside((instance) =>
      vi.spyOn(instance, "deliverPush").mockResolvedValue(undefined),
    );
    /** The machines of the other tests are away too. */
    const pushes = () =>
      deliver.mock.calls.filter(
        // Several machines make one push, which names each of them.
        (call: unknown[]) => JSON.stringify(call[1]).includes("push"),
      ).length;
    ahead = 16 * 60_000;
    expect(await statusOf(box.id)).toEqual(silent);
    await inside((instance) => instance.pushOfflineMachines(Date.now()));
    expect(pushes()).toBe(0);
    // It closes its connection and stays away.
    daemon.socket.close(1000);
    await expect.poll(() => statusOf(box.id)).toEqual({ online: false, version: null, os: null });
    ahead = 33 * 60_000;
    await inside((instance) => instance.pushOfflineMachines(Date.now()));
    expect(pushes()).toBe(1);
  });

  it("calls a silent machine offline wherever kitshn asks for it, and still ends its Sessions", async () => {
    const box = await machine("asked");
    const daemon = await box.daemon(V3_PROTOCOL);
    daemon.socket.send(
      JSON.stringify({
        type: "status",
        version: "dev",
        os: "darwin arm64",
        plugins: [
          {
            plugin: "compose",
            version: "1.0.0",
            external: false,
            capability: { workload: ["compose"] },
            ops: [{ name: "compose.stats", mode: "call", level: "view" }],
          },
        ],
        generation: crypto.randomUUID(),
      }),
    );
    await ping(daemon);
    const said = () =>
      inside(async (instance) => {
        const bridge = instance.bridge();
        const fails = (work: Promise<unknown>) =>
          Promise.race([
            work.then(
              () => "answered",
              (error: { code?: string; message: string }) => `${error.code}: ${error.message}`,
            ),
            new Promise((resolve) => setTimeout(resolve, 200, "sent")),
          ]);
        return {
          connected: bridge.connected(box.id),
          job: bridge.sendJob(box.id, 1, { kind: "backup" }),
          copies: bridge.copiesLive(box.id) !== null,
          stop: await fails(bridge.stopJob(box.id, "j1")),
          op: await fails(bridge.machineCall(box.id, box.id, "compose.stats", "owner", {})),
        };
      });
    await expect.poll(async () => (await agent(box.id)).lastSeen).not.toBeNull();
    expect(await said()).toEqual({ connected: true, job: true, copies: true, stop: "sent", op: "sent" });
    const sent = daemon.messages.length;
    ahead = 10 * 60_000;
    expect(await said()).toEqual({
      connected: false,
      job: false,
      copies: false,
      stop: `offline: The machine ${box.id} is not connected.`,
      op: `offline: The machine ${box.id} does not run compose.stats.`,
    });
    expect(daemon.messages.slice(sent)).toEqual([]);
    expect(await op("pause.set", { paused: true, lockdown: true })).toMatchObject({ ok: true });
    expect(await daemon.until("sessions-close")).toMatchObject({ jobIds: null });
    expect(await op("pause.set", { paused: false })).toMatchObject({ ok: true });
    daemon.socket.close(1000);
  });
});
