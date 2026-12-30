import { runInDurableObject } from "cloudflare:test";
import type { EventEnvelope, Graph, SubscriptionSpec } from "@kitshn/core";
import type { CardWaits, MemberId, UpdateWait } from "@kitshn/core/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { sqlScope, type SqlScope } from "../src/v3/db/cost.ts";
import * as store from "../src/v3/db/store.ts";
import { UPDATE_REASON, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import type { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { endJob, requestJobStop } from "../src/v3/kernel/exec.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import type { EventEngine } from "../src/v3/kernel/pubsub.ts";
import type { SiteGoBacks } from "../src/v3/kernel/site-go-back.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, made, op, person, setPause, v3Env, wire } from "./worker.ts";

/** Why the update of a machine waits (`waits.ts`): who learns what of it, and "Update now". */

const OLD = "111111111111";
const NEW = "abc123def456";
const HOUR = 60 * 60_000;

beforeEach(() => stubAccessCerts());

const inSql = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));

/** The Worker offers `release` to its machines. */
const offers = (release: string) =>
  runInDurableObject(kernel(), (instance) => {
    const bridge = (instance as unknown as { bridge(): { config: { release: string } } }).bridge();
    bridge.config = { ...bridge.config, release };
  });

const job = (id: string, placeId: string, caller: string, rest: Partial<store.Job> = {}) =>
  inSql((sql) =>
    store.putJob(sql, {
      id,
      placeId,
      cardId: placeId,
      kind: "exec.ssh",
      caller,
      state: "running",
      progress: null,
      summary: null,
      createdAt: Date.now(),
      ...rest,
    }),
  );

async function asPerson(email: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await accessToken("admin-aud", { email }));
  return worker.fetch(new Request(`https://kit.example.com${path}`, { ...init, headers }), v3Env);
}

/** What the map of a person says of a machine, or undefined when it does not show it. */
async function shown(id: string, email?: string) {
  const response = email === undefined ? await dev("/api/state") : await asPerson(email, "/api/state");
  const body = await response.text();
  const { connections } = JSON.parse(body) as { connections: Record<string, { update?: UpdateWait }> };
  return { update: connections[id]?.update, listed: Object.hasOwn(connections, id), body };
}

/** A connected machine on `version`. `report` sends what its daemon says each minute. */
async function connected(id: string, version = OLD, protocol = "4.9.0") {
  const box = await machine(id);
  await offers(NEW);
  const daemon = await box.daemon(protocol);
  const report = async (fields: Record<string, unknown>) => {
    const observedAt = Date.now();
    daemon.socket.send(
      JSON.stringify({ type: "session-health", sample: { state: "ready", observedAt }, ...fields }),
    );
    await vi.waitFor(async () => {
      const tunnel = await runInDurableObject(kernel(), (_, state) =>
        state
          .getWebSockets(`kitshn:place:${id}`)
          .map((socket) => socket.deserializeAttachment() as { tunnel?: { observedAt: number } })
          .find((each) => each.tunnel !== undefined),
      );
      expect(tunnel?.tunnel?.observedAt).toBeGreaterThanOrEqual(observedAt);
    });
  };
  daemon.socket.send(
    JSON.stringify({ type: "status", version, os: "linux", plugins: [], generation: crypto.randomUUID() }),
  );
  await report({});
  return { ...box, daemon, report };
}

/** The `update` job of a machine went out this long ago. */
const sentAgo = (id: string, ms: number) =>
  inSql((sql) =>
    store.putMeta(sql, `daemon-update:${id}`, JSON.stringify({ release: NEW, id: Date.now() - ms })),
  );

const stopped = (id: string) =>
  inSql((sql) => (store.getJob(sql, id)!.progress as { stopped?: true } | null)?.stopped === true);

const waiting = (jobIds: readonly string[], more: Record<string, unknown> = {}) => ({
  update: { waitedMs: 2 * HOUR, count: jobIds.length, open: jobIds.map((jobId) => ({ jobId })), ...more },
});

describe("why the update of a machine waits", () => {
  it("names the work and its person only to who may see that work, and nothing without the machine", async () => {
    const { report, daemon } = await connected("wait-a");
    const alex = await person("alex@example.com");
    const guest = await person("guest@example.com");
    const stranger = await person("stranger@example.com");
    await wire("wait-a", alex, "view");
    // Sees the machine and its metrics, and none of its Jobs.
    await wire("wait-a", guest, "view", ["place.stats"]);
    await wire("groceries", stranger, "view");
    await job("wait-a-ssh", "wait-a", alex);
    const tabs = await Promise.all(
      ["alex", "guest", "stranger"].map(async (name) => {
        const socket = (await asPerson(`${name}@example.com`, "/ws", { headers: { upgrade: "websocket" } }))
          .webSocket!;
        socket.accept();
        const heard: string[] = [];
        socket.addEventListener("message", ({ data }) => void heard.push(String(data)));
        return { socket, heard };
      }),
    );
    await report(waiting(["wait-a-ssh"]));

    const named = {
      why: "open",
      count: 1,
      open: [{ jobId: "wait-a-ssh", what: "terminal", who: "alex" }],
    };
    const { update } = await shown("wait-a");
    expect(update).toMatchObject(named);
    // The Worker counts from its own clock.
    expect(Math.abs(Date.now() - 2 * HOUR - update!.since!)).toBeLessThan(60_000);
    expect((await shown("wait-a", "alex@example.com")).update).toMatchObject(named);

    const unnamed = { ...named, open: [{ jobId: "wait-a-ssh", what: null, who: null }] };
    expect((await shown("wait-a", "guest@example.com")).update).toMatchObject(unnamed);

    const nothing = await shown("wait-a", "stranger@example.com");
    expect(nothing.listed).toBe(false);
    expect(nothing.body).not.toContain("wait-a-ssh");

    // The live events of open tabs keep to the same rule.
    const waits = (at: number) => tabs[at]!.heard.filter((text) => text.includes('"why":"open"'));
    await vi.waitFor(() => expect(waits(0)).not.toHaveLength(0));
    expect(waits(0)[0]).toContain('"who":"alex"');
    await vi.waitFor(() => expect(waits(1)).not.toHaveLength(0));
    expect(waits(1).join()).not.toContain('"who":"alex"');
    expect(tabs[2]!.heard.join()).not.toContain("wait-a");

    // Agents read the same (`state.read`).
    const read = await op("state.read", {});
    const places = read.data!["places"] as { placeId: string; connection: { update?: unknown } }[];
    expect(places.find((each) => each.placeId === "wait-a")!.connection.update).toMatchObject(named);
    for (const { socket } of tabs) socket.close();
    daemon.socket.close();
  });

  it("takes no name from a Job of another machine", async () => {
    const { report, daemon } = await connected("wait-b");
    await job("elsewhere", "vps-1", "owner");
    await report(waiting(["elsewhere", "unknown"]));
    expect((await shown("wait-b")).update!.open).toEqual([
      { jobId: "elsewhere", what: null, who: null },
      { jobId: "unknown", what: null, who: null },
    ]);
    daemon.socket.close();
  });

  it("says only that it waits for a daemon that is too old to say why, and not in the first minutes", async () => {
    const { report, daemon } = await connected("wait-c");
    await sentAgo("wait-c", 60_000);
    expect((await shown("wait-c")).update).toBeUndefined();
    await sentAgo("wait-c", 10 * 60_000);
    expect((await shown("wait-c")).update).toMatchObject({ why: "unsaid", count: 0, open: [] });
    // It cannot say either whether the update arrived, so nobody says that it did not work.
    await report({ update: null });
    expect((await shown("wait-c")).update).toMatchObject({ why: "unsaid" });
    // The next version is not there yet, so nothing is wrong.
    await offers("222222222222");
    expect((await shown("wait-c")).update).toBeUndefined();
    await offers(NEW);
    await report(waiting([]));
    expect((await shown("wait-c")).update).toMatchObject({ why: "starting" });
    daemon.socket.close();
  });

  it("says that an update did not work only when the machine had it, and nothing when it never arrived", async () => {
    const { report, daemon } = await connected("wait-g", OLD, V3_PROTOCOL);
    const job = await daemon.until("job");
    await report({ update: null });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + HOUR);
    onTestFinished(() => void vi.restoreAllMocks());
    expect((await shown("wait-g")).update).toBeUndefined();
    vi.restoreAllMocks();
    // Now it arrived, and the machine still runs its old version long after.
    daemon.socket.send(
      JSON.stringify({ type: "jobProgress", id: job!["id"], chunk: "", updateVersion: NEW }),
    );
    const kept = () => inSql((sql) => store.getMeta(sql, "daemon-update:wait-g"));
    await vi.waitFor(async () => expect(await kept()).not.toBeNull());
    expect((await shown("wait-g")).update).toBeUndefined();
    await sentAgo("wait-g", 10 * 60_000);
    expect((await shown("wait-g")).update).toMatchObject({ why: "failed" });
    daemon.socket.close();
  });

  it("says that an update failed for another reason, and offers nothing to close for it", async () => {
    const { report, daemon } = await connected("wait-e");
    await job("wait-e-ssh", "wait-e", "owner");
    await report(waiting(["wait-e-ssh"]));
    const sent = await daemon.until("job");
    expect(sent).toMatchObject({ command: { kind: "update", version: NEW } });
    const result = { ok: false, output: "The download failed." };
    daemon.socket.send(JSON.stringify({ type: "jobResult", id: sent!["id"], result, updateVersion: NEW }));
    await daemon.until("result-ack");
    // Something is still open there. Nobody closes it for this update, also before the next report.
    expect((await shown("wait-e")).update).toEqual({ why: "failed", since: null, count: 0, open: [] });
    expect((await op("place.update", { cardId: "wait-e", jobIds: ["wait-e-ssh"] })).error?.message).toBe(
      "No update waits on this machine.",
    );
    expect(await stopped("wait-e-ssh")).toBe(false);
    await report({ update: null });
    expect((await shown("wait-e")).update).toMatchObject({ why: "failed" });
    daemon.socket.close();
  });

  it("keeps the report of a machine whose plugins leave no room for the names, whichever came first", async () => {
    const { report, daemon } = await connected("wait-f");
    const names = Array.from({ length: 20 }, (_, at) => `${at}-`.padEnd(120, "x"));
    // Each letter takes two bytes, and the socket keeps 16 KiB.
    const plugin = (name: string) => ({ plugin: name, version: "€".repeat(3400), external: true, ops: [] });
    const full = [plugin("one"), plugin("two")];
    const status = (plugins: readonly object[]) =>
      daemon.socket.send(
        JSON.stringify({
          type: "status",
          version: OLD,
          os: "linux",
          plugins,
          generation: crypto.randomUUID(),
        }),
      );
    const kept = () =>
      runInDurableObject(kernel(), (_, state) => {
        const sockets = state.getWebSockets("kitshn:place:wait-f");
        const { plugins, update } = sockets.at(-1)!.deserializeAttachment() as {
          plugins: unknown[];
          update: { count: number; open: unknown[] };
        };
        return [plugins.length, update.count, update.open.length];
      });
    await report(waiting(names));
    expect(await kept()).toEqual([0, 20, 20]);
    status(full);
    await vi.waitFor(async () => expect(await kept()).toEqual([2, 20, 0]));
    await report(waiting(names));
    expect(await kept()).toEqual([2, 20, 0]);
    daemon.socket.close();
  });

  it("costs a quiet map one row, however many machines it has", async () => {
    const boxes = [];
    for (const id of ["quiet-a", "quiet-b", "quiet-c"]) boxes.push(await connected(id, NEW));
    const rows = await runInDurableObject(kernel(), (instance, { storage: { sql } }) => {
      const map = instance as unknown as {
        mapResponse(...input: [SqlStorage, Graph, MemberId, number]): Response;
        bridge(): ConnectBridge;
        waitsFor(): CardWaits;
      };
      const graph = loadGraph(sql);
      const read = () => {
        const scope: SqlScope = { cursors: [] };
        sqlScope.run(scope, () => map.mapResponse(sql, graph, "owner" as MemberId, Date.now()));
        return scope.cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0);
      };
      // The first read fills what the object keeps in memory.
      read();
      const now = read();
      const stubs = [
        vi.spyOn(map.bridge(), "update").mockReturnValue(null),
        vi.spyOn(map, "waitsFor").mockReturnValue({ runs: [], closed: {} }),
      ];
      const before = read();
      for (const stub of stubs) stub.mockRestore();
      return { before, more: now - before };
    });
    expect(rows.before).toBeGreaterThan(0);
    expect(rows.more).toBeLessThanOrEqual(1);
    for (const { daemon } of boxes) daemon.socket.close();
  });

  it("says nothing of a machine that is up to date, and writes no row for what a machine reports", async () => {
    const { report, daemon } = await connected("wait-d", NEW);
    const before = await inSql((sql) => store.totalChanges(sql));
    await report({ ...waiting(["gone"]), singleMs: 0 });
    await report({ singleMs: 60_000, large: { lostMs: 120_000, changedMs: 60_000 } });
    expect(await inSql((sql) => store.totalChanges(sql))).toBe(before);
    const { update, body } = await shown("wait-d");
    expect(update).toBeUndefined();
    const { connections } = JSON.parse(body) as {
      connections: Record<string, { tunnel: { singleSince?: number; large?: Record<string, number> } }>;
    };
    expect(Math.abs(Date.now() - 60_000 - connections["wait-d"]!.tunnel.singleSince!)).toBeLessThan(30_000);
    const { lostSince, changedAt } = connections["wait-d"]!.tunnel.large!;
    expect(changedAt! - lostSince!).toBe(60_000);
    expect(Math.abs(Date.now() - 60_000 - changedAt!)).toBeLessThan(30_000);
    await report({});
    expect((await shown("wait-d")).body).not.toMatch(/singleSince|lostSince/);
    daemon.socket.close();
  });
});

/** Whose turn it is: the update of a machine, or the next run of an event (`machines/update-turn`). */
describe("an update and the runs of events", () => {
  const LINE = "It waits until its machine has its update. That starts when the runs there end.";
  type Box = Awaited<ReturnType<typeof connected>>;
  let events = 0;
  /** A subscription for an event of its own. `publish` makes one more run. */
  async function builds(on: Box, runOn: readonly string[], more: object = {}) {
    const handler = { kind: "command", run: "make" };
    const spec = { on: "place.boot", where: { subject: on.id }, runOn, handler, ...more };
    const subscriptionId = await made("subscriptions.create", spec, "subscriptionId");
    // Its runs that wait would show on the map of a later test.
    onTestFinished(async () => void (await op("subscriptions.delete", { subscriptionId })));
    return {
      publish: async () => {
        const bootId = `${on.id}-${++events}`;
        const data = { placeId: on.id, bootId };
        await on.op("events.publish", { type: "place.boot", subject: on.id, id: bootId, data });
      },
      list: async () =>
        (await op("deliveries.list", { subscriptionId })).data!["deliveries"] as {
          state: string;
          error: string | null;
        }[],
    };
  }
  const claim = async (box: Box) =>
    (await box.op("deliveries.claim", { pinnedRecipes: true })).data!["delivery"] as {
      deliveryId: string;
      attempt: number;
    } | null;
  const done = (box: Box, { deliveryId, attempt }: { deliveryId: string; attempt: number }) =>
    box.op("deliveries.complete", {
      deliveryId,
      attempt,
      outcome: { _tag: "exited", code: 0, signal: null },
    });
  /** Waits for a `deliveries.wake` that comes after this line. */
  const woken = ({ daemon }: Box) => {
    const before = daemon.messages.filter(({ type }) => type === "deliveries.wake").length;
    return () => daemon.until("deliveries.wake", before + 1);
  };
  const jobOf = ({ deliveryId, attempt }: { deliveryId: string; attempt: number }) =>
    `${deliveryId}_${attempt}`;

  it("starts no new run while only runs hold the update, and says so", async () => {
    const box = await connected("turn-a", OLD, V3_PROTOCOL);
    const { publish, list } = await builds(box, ["turn-a"]);
    await publish();
    await publish();
    const first = (await claim(box))!;
    await box.report(waiting([jobOf(first)]));
    expect((await shown("turn-a")).update).toMatchObject({
      why: "open",
      takesRuns: false,
      open: [{ jobId: jobOf(first), what: "command", run: true }],
    });
    expect(await claim(box)).toBeNull();
    // The build ends, and its machine asks at once, before its next report.
    await done(box, first);
    expect(await claim(box)).toBeNull();
    expect(await list()).toMatchObject([{ state: "pending", error: LINE }, { state: "succeeded" }]);
    // Then the update goes on, and the machine comes back.
    box.daemon.socket.close();
    const back = await connected("turn-a", NEW, V3_PROTOCOL);
    await back.report({ update: null });
    expect(await claim(back)).not.toBeNull();
    back.daemon.socket.close();
  });

  it("leaves the run to another machine of the set", async () => {
    const box = await connected("turn-b", OLD, V3_PROTOCOL);
    const other = await connected("turn-c", NEW, V3_PROTOCOL);
    const { publish, list } = await builds(box, ["turn-b", "turn-c"]);
    await publish();
    const first = (await claim(box))!;
    await box.report(waiting([jobOf(first)]));
    await publish();
    expect(await claim(box)).toBeNull();
    expect(await list()).toMatchObject([{ state: "pending", error: null }, { state: "leased" }]);
    const second = (await claim(other))!;
    expect(second.attempt).toBe(1);
    // Both wait for an update now, so the next one stays in line.
    await other.report(waiting([jobOf(second)]));
    await publish();
    expect([await claim(box), await claim(other)]).toEqual([null, null]);
    expect((await list())[0]).toMatchObject({ state: "pending", error: LINE });
    box.daemon.socket.close();
    other.daemon.socket.close();
  });

  it("starts runs as usual while a terminal holds the update, and stops once it closed", async () => {
    const box = await connected("turn-d", OLD, V3_PROTOCOL);
    const { publish } = await builds(box, ["turn-d"]);
    await job("turn-d-ssh", "turn-d", "owner");
    await publish();
    await box.report(waiting(["turn-d-ssh"]));
    expect((await shown("turn-d")).update).toMatchObject({ why: "open", takesRuns: true });
    const first = (await claim(box))!;
    await publish();
    await box.report(waiting([jobOf(first)]));
    expect(await claim(box)).toBeNull();
    // Somebody opens a terminal in the meantime, so the machine hears that it can go on.
    const heard = woken(box);
    await box.report(waiting([jobOf(first), "turn-d-ssh"]));
    expect(await heard()).toBeDefined();
    expect(await claim(box)).not.toBeNull();
    box.daemon.socket.close();
  });

  it("counts a deploy as work that ends, and nothing that it does not know", async () => {
    const box = await connected("turn-e", OLD, V3_PROTOCOL);
    const { publish } = await builds(box, ["turn-e"]);
    await publish();
    await job("turn-e-deploy", "turn-e", "owner", { kind: "deploy" });
    await box.report(waiting(["turn-e-deploy"]));
    expect(await claim(box)).toBeNull();
    // Something without a name, and no run of an event that it could be.
    await box.report(waiting(["turn-e-deploy"], { count: 2 }));
    const first = (await claim(box))!;
    expect(first).not.toBeNull();
    // Now it can be that run: the function of a recipe has no Job.
    await box.report(waiting(["turn-e-deploy"], { count: 2 }));
    expect((await shown("turn-e")).update).toMatchObject({ takesRuns: false });
    box.daemon.socket.close();
  });

  it("keeps the next run back from the moment that the machine has its update", async () => {
    const box = await connected("turn-f", OLD, V3_PROTOCOL);
    const { publish } = await builds(box, ["turn-f"]);
    await publish();
    const { id } = (await box.daemon.until("job")) as unknown as { id: number };
    box.daemon.socket.send(JSON.stringify({ type: "jobProgress", id, chunk: "", updateVersion: NEW }));
    await vi.waitFor(() => inSql((sql) => expect(store.getMeta(sql, "daemon-update:turn-f")).not.toBeNull()));
    expect(await claim(box)).toBeNull();
    // The update did not work, so the machine goes on with its version.
    const heard = woken(box);
    const result = { ok: false, output: "no download" };
    box.daemon.socket.send(JSON.stringify({ type: "jobResult", id, updateVersion: NEW, result }));
    expect(await heard()).toBeDefined();
    expect(await claim(box)).not.toBeNull();
    box.daemon.socket.close();
  });
});

describe("Update now", () => {
  it("closes exactly what the caller read about, and a command that it ends counts as stopped", async () => {
    const { report, daemon } = await connected("now-a");
    await job("now-ssh", "now-a", "owner");
    await job("now-run", "now-a", "owner", { kind: "exec.run", summary: "make" });
    await job("now-followed", "now-a", "owner", { kind: "exec.run", summary: "train" });
    await job("now-later", "now-a", "owner");
    // The machine calls these two open too. One belongs to another machine, and one ended.
    await job("now-other", "vps-1", "owner");
    await job("now-ended", "now-a", "owner", { state: "succeeded" });
    await job("now-unsaid", "now-a", "owner");
    await report(
      waiting([], {
        count: 6,
        open: [
          { jobId: "now-other" },
          { jobId: "now-ended" },
          { jobId: "now-ssh" },
          { jobId: "now-run" },
          { jobId: "now-followed", follows: true },
          { jobId: "now-later" },
        ],
      }),
    );
    const named = ["now-other", "now-ended", "now-ssh", "now-run", "now-followed"];
    const jobIds = [...named, "now-unsaid"];
    expect(await op("place.update", { cardId: "now-a", jobIds })).toMatchObject({
      ok: true,
      data: { closed: 5 },
    });
    expect(await daemon.until("sessions-close")).toMatchObject({
      jobIds: named,
      reason: UPDATE_REASON,
    });
    expect(await stopped("now-run")).toBe(true);
    // It only loses its viewer and goes on.
    expect(await stopped("now-followed")).toBe(false);
    for (const id of ["now-later", "now-other", "now-ended", "now-unsaid"])
      expect(await stopped(id), id).toBe(false);
    // The map knows it before the next report.
    expect((await shown("now-a")).update).toMatchObject({ count: 1, open: [{ jobId: "now-later" }] });
    daemon.socket.close();
  });

  it("leaves a deploy alone, and nothing else stops one", async () => {
    const { report, daemon } = await connected("now-e");
    const viewer = await person("no-deploys@example.com");
    await wire("now-e", viewer, "view", ["place.stats"]);
    await job("now-e-ssh", "now-e", "owner");
    await job("now-e-deploy", "now-e", "owner", { kind: "deploy", summary: "compose.deploy_bundle" });
    await job("now-e-publish", "now-e", "owner", { kind: "session", summary: "service.publish" });
    const ids = ["now-e-ssh", "now-e-deploy", "now-e-publish"];
    await report(waiting(ids));
    const stays = async (email?: string) =>
      (await shown("now-e", email)).update!.open.map((each) => each.stays);
    expect(await stays()).toEqual([undefined, "now-e", undefined]);
    // The deploy is why there may be no button, so its app has no name for them.
    expect(await stays("no-deploys@example.com")).toEqual([undefined, null, undefined]);

    const update = () => op("place.update", { cardId: "now-e", jobIds: ids });
    expect(await update()).toMatchObject({ ok: true, data: { closed: 2 } });
    expect(await daemon.until("sessions-close")).toMatchObject({ jobIds: ["now-e-ssh", "now-e-publish"] });
    expect((await shown("now-e")).update).toMatchObject({ count: 1, open: [{ jobId: "now-e-deploy" }] });
    expect((await update()).error?.message).toContain("the update starts by itself after it");

    const stop = () => op("jobs.stop", { cardId: "now-e", jobId: "now-e-deploy" });
    expect((await stop()).error?.message).toContain("A deploy does not stop");
    expect(await stopped("now-e-deploy")).toBe(false);
    daemon.socket.close();
  });

  it("leaves no mark when nothing was closed, and keeps one that was there before", async () => {
    const { report, daemon } = await connected("now-c");
    await job("now-c-run", "now-c", "owner", { kind: "exec.run" });
    await job("now-c-stopping", "now-c", "owner", { kind: "exec.run", progress: { stopped: true } });
    await report(waiting(["now-c-run", "now-c-stopping"]));
    const send = WebSocket.prototype.send;
    const broken = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
      if (typeof data === "string" && data.includes("sessions-close")) throw new Error("The socket is gone.");
      return send.call(this, data);
    });
    onTestFinished(() => broken.mockRestore());
    const update = () => op("place.update", { cardId: "now-c", jobIds: ["now-c-run", "now-c-stopping"] });
    expect((await update()).error?.code).toBe("offline");
    expect([await stopped("now-c-run"), await stopped("now-c-stopping")]).toEqual([false, true]);
    broken.mockRestore();
    expect((await update()).data).toEqual({ closed: 2 });
    expect(await stopped("now-c-run")).toBe(true);
    daemon.socket.close();
  });

  it("lets nothing that somebody stopped read as failed, however it ended", async () => {
    const ends = [
      { code: 0, signal: null },
      { code: 1, signal: null },
      { code: null, signal: null },
      { code: null, signal: "SIGHUP" },
      { error: "The Job changed before dispatch." },
      "lost",
    ] as const;
    const states = await inSql((sql) =>
      ends.map((end, at) =>
        [true, false].map((stop) => {
          const id = `end-${at}-${stop}`;
          store.putJob(sql, {
            id,
            placeId: "vps-1",
            cardId: "vps-1",
            kind: "exec.run",
            caller: "owner",
            state: "running",
            progress: null,
            summary: null,
            createdAt: 1,
          });
          if (stop) requestJobStop(sql, id);
          return endJob(sql, id, end, 2)!.state;
        }),
      ),
    );
    expect(states).toEqual([
      ["succeeded", "succeeded"],
      ["canceled", "failed"],
      ["canceled", "failed"],
      ["canceled", "failed"],
      ["canceled", "failed"],
      ["lost", "lost"],
    ]);
  });

  it("cancels the run of an event, so that nothing starts it again", async () => {
    const { report, daemon, op: asMachine } = await connected("now-r", OLD, V3_PROTOCOL);
    const handler = { kind: "command", run: "make" };
    const spec = { on: "place.boot", where: { subject: "now-r" }, runOn: "now-r", handler };
    const subscriptionId = await made("subscriptions.create", spec, "subscriptionId");
    const data = { placeId: "now-r", bootId: "b" };
    await asMachine("events.publish", { type: "place.boot", subject: "now-r", id: "now-r-boot", data });
    const claimed = await asMachine("deliveries.claim", { pinnedRecipes: true });
    const { deliveryId } = claimed.data!["delivery"] as { deliveryId: string };
    const jobId = `${deliveryId}_1`;
    await report(waiting([jobId]));
    expect(await op("place.update", { cardId: "now-r", jobIds: [jobId] })).toMatchObject({ ok: true });
    expect(await daemon.until("sessions-close")).toMatchObject({ jobIds: [jobId] });
    expect((await op("deliveries.list", { subscriptionId })).data?.["deliveries"]).toMatchObject([
      { state: "canceled", executions: [{ id: jobId, state: "stopping" }] },
    ]);
    daemon.socket.close();
  });

  it("names what it closes in a request only when the caller may see all of it", async () => {
    const { report, daemon } = await connected("now-d");
    await job("now-d-ssh", "now-d", "owner");
    await job("now-d-run", "now-d", "owner", { kind: "exec.run" });
    await report(waiting(["now-d-ssh", "now-d-run"]));
    const textFor = async (email: string, ops: string[], jobIds: string[]) => {
      const who = await person(email);
      const wired = { wireId: null, targetKind: "card", targetId: "now-d", who, level: "control", ops };
      await made("wire.set", { ...wired, needsPasskey: false, asks: "owner", endsAt: null }, "wireId");
      // A Wire that asks lets nothing run by itself, so the read of the Jobs needs one of its own.
      if (ops.includes("jobs.list")) await wire("now-d", who, "view", ["jobs.list"]);
      const answer = await op("place.update", { cardId: "now-d", jobIds }, email);
      const { askId } = answer as unknown as { askId: string };
      return JSON.stringify(await inSql((sql) => store.getAsk(sql, askId)!.spec));
    };
    const both = ["now-d-ssh", "now-d-run"];
    expect(await textFor("sees-jobs@example.com", ["place.update", "jobs.list"], both)).toContain(
      "close 1 open terminal and 1 running command on",
    );
    expect(await textFor("no-jobs@example.com", ["place.update"], both)).toContain("close 2 open things on");
    expect(await textFor("no-job@example.com", ["place.update"], ["now-d-ssh"])).toContain(
      "close 1 open thing on",
    );
    daemon.socket.close();
  });

  it("needs control of the machine, a kitshn that is not paused, and an update that waits", async () => {
    const { report, daemon } = await connected("now-b");
    const viewer = await person("viewer@example.com");
    await wire("now-b", viewer, "use");
    await job("now-b-ssh", "now-b", "owner");
    await report(waiting(["now-b-ssh"]));
    const update = (email: string | null = null) =>
      op("place.update", { cardId: "now-b", jobIds: ["now-b-ssh"] }, email);
    expect((await update("viewer@example.com")).error?.code).toBe("refused");
    await setPause("pause");
    expect((await update()).ok).toBe(false);
    await setPause("off");
    await report({ update: null });
    expect((await update()).error).toMatchObject({ message: "No update waits on this machine." });
    expect(daemon.messages.filter(({ type }) => type === "sessions-close")).toEqual([]);
    daemon.socket.close();
    await vi.waitFor(async () => expect((await update()).error?.code).toBe("offline"));
  });
});

describe("runs that wait for a machine", () => {
  it("shows them on the map of who sees the machine, and tells nobody else that it is offline", async () => {
    await machine("runs-box");
    const sees = await person("sees@example.com");
    const app = await person("app-only@example.com");
    for (const who of [sees, app]) await wire("groceries", who, "control");
    await wire("runs-box", sees, "view");
    await runInDurableObject(kernel(), (instance, { storage }) => {
      const spec = {
        on: "site.submitted",
        where: { subject: "groceries" },
        runOn: "runs-box",
        handler: { kind: "command", run: "true" },
      };
      const { sql } = storage;
      const event = {
        id: "e1",
        source: "kitshn",
        type: "site.submitted",
        v: 1,
        subject: "groceries",
        time: 1,
      };
      const events = (instance as unknown as { events(): EventEngine }).events();
      events.putSubscription("runs-sub", "owner" as MemberId, spec as unknown as SubscriptionSpec, 1, 1);
      events.publish(
        loadGraph(sql),
        {
          ...event,
          seq: 1,
          causationId: null,
          depth: 0,
          data: { collection: "o", rowId: "1" },
        } as unknown as EventEnvelope,
        1000,
        () => false,
      );
    });
    const runs = async (email?: string) => {
      const { body } = await shown("runs-box", email);
      return (JSON.parse(body) as { waits: CardWaits }).waits.runs;
    };
    const waits = [{ cardId: "groceries", machines: ["runs-box"], count: 1, since: 1000 }];
    expect(await runs()).toEqual(waits);
    expect(await runs("sees@example.com")).toEqual(waits);
    expect(await runs("app-only@example.com")).toEqual([]);
  });
});

describe("an app that is closed", () => {
  it("offers Undo only to who may undo", async () => {
    const may = await person("may-undo@example.com");
    const views = await person("may-view@example.com");
    await wire("groceries", may, "control");
    await wire("groceries", views, "view");
    const wait = { since: 5, to: 3, stuck: true, undo: { change: 2, at: 4 } };
    await runInDurableObject(kernel(), (instance) => {
      const { goBacks } = instance as unknown as { goBacks: SiteGoBacks };
      const stub = vi.spyOn(goBacks, "waiting").mockReturnValue([["groceries", wait]]);
      onTestFinished(() => stub.mockRestore());
    });
    const closed = async (email?: string) =>
      (JSON.parse((await shown("groceries", email)).body) as { waits: CardWaits }).waits.closed;
    expect(await closed()).toEqual({ groceries: wait });
    expect(await closed("may-undo@example.com")).toEqual({ groceries: wait });
    expect(await closed("may-view@example.com")).toEqual({ groceries: { ...wait, undo: null } });
  });
});

describe("an update that one person approves", () => {
  const start = async (id: string) => {
    const box = await connected(id);
    const email = id + "@example.com";
    const who = await person(email);
    const ops = ["place.update"];
    const wired = { wireId: null, targetKind: "card", targetId: id, who, level: "control", ops };
    await made("wire.set", { ...wired, needsPasskey: false, asks: "owner", endsAt: null }, "wireId");
    await wire(id, who, "view", ["jobs.list"]);
    await job(id + "-ssh", id, "owner");
    await job(id + "-run", id, "owner", { kind: "exec.run" });
    const jobIds = [id + "-ssh", id + "-run"];
    const send = async () =>
      (await op("place.update", { cardId: id, jobIds }, email)) as unknown as { ok: boolean; askId?: string };
    const approve = async (askId: string) => {
      const spec = await inSql((sql) => store.getAsk(sql, askId)!.spec);
      const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect(await op("ask.answer", answer)).toMatchObject({ ok: true });
      return spec as unknown as { text: string };
    };
    return { ...box, jobIds, send, approve };
  };
  it("closes no more than the page named", async () => {
    const { report, jobIds, send, approve, daemon } = await start("rev-a");
    await report(waiting([jobIds[0]!]));
    const { text } = await approve((await send()).askId!);
    expect(text).toContain("close 2 open things");
    await report(waiting(jobIds));
    expect(await send()).toMatchObject({ ok: true, data: { closed: 2 } });
    daemon.socket.close();
  });
  it("asks nobody before an update waits", async () => {
    const { send, daemon } = await start("rev-b");
    const answer = await send();
    expect(answer.askId).toBeUndefined();
    expect(answer).toMatchObject({ ok: false, error: { message: "No update waits on this machine." } });
    daemon.socket.close();
  });
});
