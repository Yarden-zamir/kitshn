import { runInDurableObject } from "cloudflare:test";
import type { EventEnvelope, SubscriptionSpec } from "@kitshn/core";
import type { CardWaits, MemberId, UpdateWait } from "@kitshn/core/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "../src/v3/db/store.ts";
import { UPDATE_REASON } from "../../daemon/src/v3/protocol.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import type { EventEngine } from "../src/v3/kernel/pubsub.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { dev, kernel, op, person, setPause, v3Env, wire } from "./worker.ts";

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
async function connected(id: string, version = OLD) {
  const box = await machine(id);
  await offers(NEW);
  const daemon = await box.daemon("4.9.0");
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
    // A daemon that says that nothing waits took the update, and it did not hold.
    await report({ update: null });
    expect((await shown("wait-c")).update).toMatchObject({ why: "failed" });
    // The next version is not there yet, so nothing is wrong.
    await offers("222222222222");
    expect((await shown("wait-c")).update).toBeUndefined();
    await offers(NEW);
    await report(waiting([]));
    expect((await shown("wait-c")).update).toMatchObject({ why: "starting" });
    daemon.socket.close();
  });

  it("says nothing of a machine that is up to date, and writes no row for what a machine reports", async () => {
    const { report, daemon } = await connected("wait-d", NEW);
    const before = await inSql((sql) => store.totalChanges(sql));
    await report({ ...waiting(["gone"]), singleMs: 0 });
    await report({ singleMs: 60_000 });
    expect(await inSql((sql) => store.totalChanges(sql))).toBe(before);
    const { update, body } = await shown("wait-d");
    expect(update).toBeUndefined();
    const { connections } = JSON.parse(body) as {
      connections: Record<string, { tunnel: { singleSince?: number } }>;
    };
    expect(Math.abs(Date.now() - 60_000 - connections["wait-d"]!.tunnel.singleSince!)).toBeLessThan(30_000);
    await report({});
    expect((await shown("wait-d")).body).not.toContain("singleSince");
    daemon.socket.close();
  });
});

describe("Update now", () => {
  it("closes exactly what the caller read about, and a command that it ends counts as stopped", async () => {
    const { report, daemon } = await connected("now-a");
    await job("now-ssh", "now-a", "owner");
    await job("now-run", "now-a", "owner", { kind: "exec.run", summary: "make" });
    await job("now-followed", "now-a", "owner", { kind: "exec.run", summary: "train" });
    await job("now-later", "now-a", "owner");
    await job("now-other", "vps-1", "owner");
    await report(
      waiting([], {
        count: 4,
        open: [
          { jobId: "now-ssh" },
          { jobId: "now-run" },
          { jobId: "now-followed", follows: true },
          { jobId: "now-later" },
        ],
      }),
    );
    const jobIds = ["now-ssh", "now-run", "now-followed", "now-other"];
    expect(await op("place.update", { cardId: "now-a", jobIds })).toMatchObject({
      ok: true,
      data: { closed: 3 },
    });
    expect(await daemon.until("sessions-close")).toMatchObject({
      jobIds: ["now-ssh", "now-run", "now-followed"],
      reason: UPDATE_REASON,
    });
    const stopped = (id: string) =>
      inSql((sql) => (store.getJob(sql, id)!.progress as { stopped?: true } | null)?.stopped === true);
    expect(await stopped("now-run")).toBe(true);
    // It only loses its viewer and goes on.
    expect(await stopped("now-followed")).toBe(false);
    expect(await stopped("now-later")).toBe(false);
    expect(await stopped("now-other")).toBe(false);
    // The map knows it before the next report.
    expect((await shown("now-a")).update).toMatchObject({ count: 1, open: [{ jobId: "now-later" }] });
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
