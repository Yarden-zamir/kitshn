import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  DEFAULT_HANDLER_TIMEOUT_MS,
  KITSHN_ROOM_ID,
  type EventOpName,
  MAX_SNOOZES,
  NO_RECIPE_RUNTIME,
  PLACE_EDGE_ID,
  type CardId,
  type EventEnvelope,
  type EventType,
  type MemberId,
  type RunEnd,
  type SubscriptionSpec,
  jobExecution,
} from "@kitshn/core";
import { trackSql } from "../src/v3/db/cost.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card as fixture } from "../src/v3/db/testkit.ts";
import { checkView } from "../src/v3/kernel/commit-checks.ts";
import { jobsFor } from "../src/v3/kernel/job-builds.ts";
import { jobView } from "../src/v3/kernel/exec.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import {
  NOT_APPROVED,
  DELIVERIES_KEPT_MS,
  EVENT_ROWS_PER_DAY,
  EVENT_ROWS_PER_DAY_PAID,
  EventEngine,
  EventError,
  FALLBACK_AFTER_MS,
  LEASE_MS,
  ROWS_PER_DELIVERY,
  backoffMs,
  runOnProblem,
  specProblem,
  codeProblem,
  subscriberProblem,
  WAITING_READ,
  triggerUntil,
  waitsForMachine,
} from "../src/v3/kernel/pubsub.ts";
import { NEEDS_ASK, opHandlerOutcome, runEventOp, subscriberCaller } from "../src/v3/kernel/event-ops.ts";
import { NO_ASK_MESSAGE } from "../src/v3/kernel/op.ts";
import { syncPlaceSets } from "../src/v3/kernel/place-sets.ts";
import { runWait } from "../src/v3/kernel/run-waits.ts";
import type { V3Db } from "./v3-db-worker.ts";

/** The deliveries engine (pubsub.ts) on a real SQLite Durable Object: leases, fencing, policies and the row budget. */

const NOW = Date.UTC(2026, 11, 10, 12);
const namespace = (env as unknown as { V3_DB: DurableObjectNamespace<V3Db> }).V3_DB;
const ANA = "ana" as MemberId;
const MAC = "mac" as CardId;
const PI = "pi" as CardId;
const SHA = "c".repeat(40);

type Delivery = Record<string, SqlStorageValue> & {
  id: string;
  subscription_id: string;
  error: string | null;
};

interface World {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly engine: EventEngine;
  readonly online: Set<CardId>;
  readonly isOnline: (place: CardId) => boolean;
  /** Subscribes as ana (or `owner`) with a command handler on mac, unless `spec` says otherwise; undefined drops a key. */
  subscribe(spec: Readonly<Record<string, unknown>>, id?: string, owner?: MemberId): string;
  publish(event: Partial<EventEnvelope>, now?: number): { deliveries: number; skipped: number };
  row(id: string): Delivery;
  rows(): Delivery[];
}

/**
 * Two machines in the Room team, mac and pi, each with its place leaf, a Compose card `app` on mac, and ana with full
 * control of team: she may subscribe to every event there and run on both machines.
 */
const withWorld = <R>(body: (world: World) => R) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => {
    migrateV3(state.storage);
    const sql = state.storage.sql;
    store.putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    for (const id of [MAC, PI]) {
      store.putCard(sql, fixture(id, { roomId: "team", capabilities: { place: { kind: "machine" } } }));
      store.putMember(sql, {
        id: `leaf-${id}`,
        kind: "leaf",
        verifier: "place",
        externalId: id,
        body: { name: id },
      });
    }
    store.putCard(
      sql,
      fixture("app", {
        roomId: "team",
        placeId: MAC,
        capabilities: { workload: { driver: "compose", repoId: "42" } },
      }),
    );
    store.putMember(sql, {
      id: ANA,
      kind: "leaf",
      verifier: "person",
      externalId: "ana@example.com",
      body: {},
    });
    store.putWire(sql, {
      id: "w-ana",
      targetKind: "room",
      targetId: "team",
      who: ANA,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const engine = new EventEngine(state.storage);
    const online = new Set<CardId>([MAC, PI]);
    const isOnline = (place: CardId) => online.has(place);
    let seq = 0;
    const world: World = {
      storage: state.storage,
      sql,
      engine,
      online,
      isOnline,
      subscribe(spec, id = crypto.randomUUID(), owner = ANA) {
        const full = {
          on: "job.ended",
          where: { subject: "app" },
          runOn: "mac",
          handler: { kind: "command", run: "notify" },
          ...spec,
        };
        const open = engine.putSubscription(
          id,
          owner,
          Object.fromEntries(
            Object.entries(full).filter(([, value]) => value !== undefined),
          ) as unknown as SubscriptionSpec,
          NOW,
          NOW,
        );
        engine.carryOver(loadGraph(sql), id, open, NOW, isOnline);
        return id;
      },
      publish(event, now = NOW) {
        seq += 1;
        return engine.publish(
          loadGraph(sql),
          {
            id: `e${seq}`,
            source: "kitshn",
            type: "job.ended" as EventType,
            v: 1,
            subject: "app" as CardId,
            time: now,
            seq,
            causationId: null,
            depth: 0,
            data: { jobId: `j${seq}`, kind: "deploy", state: "failed", exitCode: 1, placeId: MAC },
            ...event,
          },
          now,
          isOnline,
        );
      },
      row: (id) => sql.exec<Delivery>("SELECT * FROM deliveries WHERE id = ?", id).one(),
      rows: () =>
        sql
          .exec<Delivery>("SELECT * FROM deliveries ORDER BY created_at, event_id, subscription_id")
          .toArray(),
    };
    return body(world);
  });

const claim = (world: World, place: CardId, now = NOW) =>
  world.engine.claim(loadGraph(world.sql), place, now, world.isOnline);

/** "Run again" of a build. Answers its new run, or why there is none. */
const again = (world: World, id: string, now: number, key: string = crypto.randomUUID()): string => {
  try {
    return world.engine.again(loadGraph(world.sql), id, key, now, world.isOnline);
  } catch (error) {
    return (error as Error).message;
  }
};

describe("publishing", () => {
  it("reads and writes nothing for an event that nobody subscribes to", () =>
    withWorld((world) => {
      expect(world.publish({})).toEqual({ deliveries: 0, skipped: 0 });
      expect(world.rows()).toEqual([]);
      expect(world.engine.rowsToday(NOW)).toBe(0);
    }));

  it("writes one delivery per subscriber, once per event, and counts the real rows against the day", () =>
    withWorld((world) => {
      world.subscribe({}, "s1");
      world.subscribe({ where: { subject: { room: "team" } } }, "s2");
      // Another card, another match, no row.
      world.subscribe({ where: { subject: "app", match: { state: "succeeded" } } }, "s3");
      const before = world.engine.rowsToday(NOW);
      expect(world.publish({ id: "e-same" })).toEqual({ deliveries: 2, skipped: 0 });
      const spent = world.engine.rowsToday(NOW) - before;
      expect(spent).toBeGreaterThan(2);
      expect(spent).toBeLessThanOrEqual(2 * ROWS_PER_DELIVERY);
      // The inbox of each subscriber: the same (source, id) never lands twice.
      expect(world.publish({ id: "e-same" })).toEqual({ deliveries: 0, skipped: 2 });
      expect(world.rows().map((row) => [row["subscription_id"], row["state"], row["attempt"]])).toEqual([
        ["s1", "pending", 0],
        ["s2", "pending", 0],
      ]);
    }));

  it("halts the fan-out with a clear refusal when the day's row budget is spent", () =>
    withWorld((world) => {
      world.subscribe({});
      store.putMeta(world.sql, "event_rows:2026-12-10", String(EVENT_ROWS_PER_DAY - ROWS_PER_DELIVERY + 1));
      expect(() => world.publish({})).toThrow(EventError);
      expect(world.rows()).toEqual([]);
      // A new UTC day starts a new budget and drops the old count.
      const tomorrow = NOW + 24 * 60 * 60_000;
      expect(world.publish({}, tomorrow).deliveries).toBe(1);
      expect(store.getMeta(world.sql, "event_rows:2026-12-10")).toBeNull();
    }));

  it("has ten times the budget on the paid plan, and work that waited starts", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({ id: "a" });
      store.putMeta(world.sql, "event_rows:2026-12-10", String(EVENT_ROWS_PER_DAY));
      expect(world.engine.budgetSpent(NOW)).toBe(true);
      expect(claim(world, MAC)).toBeNull();
      store.putMeta(world.sql, "cloudflare_plan", JSON.stringify({ plan: "paid", at: NOW }));
      expect(world.engine.budgetSpent(NOW)).toBe(false);
      expect(world.engine.wakePlaces(NOW, () => loadGraph(world.sql))).toEqual(new Set([MAC]));
      expect(claim(world, MAC)).not.toBeNull();
      store.putMeta(world.sql, "event_rows:2026-12-10", String(EVENT_ROWS_PER_DAY_PAID));
      expect(world.engine.budgetSpent(NOW)).toBe(true);
      expect(() => world.publish({ id: "b" })).toThrow("its 500000 event rows of today");
    }));

  it("dead-letters an event that a chain of handlers made 4 deep", () =>
    withWorld((world) => {
      world.subscribe({});
      expect(world.publish({ depth: 3 }).deliveries).toBe(1);
      expect(world.publish({ depth: 4, causationId: "d-parent" }).deliveries).toBe(1);
      expect(world.rows().map((row) => [row["state"], row["depth"]])).toEqual([
        ["pending", 3],
        ["dead", 4],
      ]);
      expect(world.rows()[1]!.error).toContain("Loop guard");
    }));

  it("skips a subscriber that lost its Wire, and writes nothing for it", () =>
    withWorld((world) => {
      world.subscribe({});
      store.deleteWire(world.sql, "w-ana");
      expect(world.publish({})).toEqual({ deliveries: 0, skipped: 1 });
      expect(world.rows()).toEqual([]);
    }));

  it("skips an event while every machine is offline, or keeps one run with catchUp", () =>
    withWorld((world) => {
      world.subscribe({}, "plain");
      world.subscribe({ catchUp: true }, "catch");
      world.online.clear();
      world.publish({});
      world.publish({});
      expect(world.rows().map((row) => row["subscription_id"])).toEqual(["catch"]);
    }));
});

describe("policies", () => {
  it("cancel-previous cancels the open run of the same key, and drop drops a new one at the limit", () =>
    withWorld((world) => {
      world.subscribe({ concurrency: { mode: "cancel-previous", key: "kind" } }, "cancel");
      world.subscribe({ concurrency: { mode: "drop", limit: 1 } }, "drop");
      world.publish({});
      const leased = claim(world, MAC)!;
      expect(leased.sub.id).toBe("cancel");
      world.publish({});
      const states = world.rows().map((row) => [row["subscription_id"], row["state"]]);
      expect(states).toEqual([
        ["cancel", "canceled"],
        ["drop", "pending"],
        ["cancel", "pending"],
      ]);
      // The canceled lease learns it at its heartbeat, and never comes back.
      expect(
        world.engine.heartbeat(loadGraph(world.sql), MAC, { deliveryId: leased.row.id, attempt: 1 }, NOW),
      ).toBe("canceled");
    }));

  it("queue leases at most `limit` deliveries of a key at once", () =>
    withWorld((world) => {
      world.subscribe({ concurrency: { mode: "queue", limit: 1 } });
      world.publish({});
      world.publish({});
      expect(claim(world, MAC)).not.toBeNull();
      expect(claim(world, MAC)).toBeNull();
    }));

  it("debounce keeps the last event of a quiet window, and throttle drops what passes its cap", () =>
    withWorld((world) => {
      world.subscribe({ debounce: { period: 60_000 } }, "debounce");
      world.subscribe(
        { throttle: { limit: 1, period: 60_000 }, handler: { kind: "command", run: "t" } },
        "throttle",
      );
      world.publish({ id: "first" });
      world.publish({ id: "second" }, NOW + 1000);
      const of = (sub: string) =>
        world
          .rows()
          .filter((row) => row["subscription_id"] === sub)
          .map((row) => [row["event_id"], row["state"], row["next_at"]]);
      expect(of("debounce")).toEqual([
        ["first", "dropped", null],
        ["second", "pending", NOW + 1000 + 60_000],
      ]);
      expect(of("throttle")).toEqual([["first", "pending", NOW]]);
      // Not due yet: nothing to claim before the quiet window ends.
      expect(claim(world, MAC, NOW + 1000)?.sub.id).toBe("throttle");
      expect(claim(world, MAC, NOW + 1000)).toBeNull();
      expect(claim(world, MAC, NOW + 62_000)?.sub.id).toBe("debounce");
    }));

  it("drops a delivery that no machine took before startTimeout", () =>
    withWorld((world) => {
      world.subscribe({ startTimeout: 60_000 });
      world.publish({});
      expect(world.engine.nextDue(NOW)).toBe(NOW + 60_000);
      expect(world.engine.tick(NOW + 60_000, () => loadGraph(world.sql)).dropped).toBe(1);
      expect(world.rows()[0]!["state"]).toBe("dropped");
    }));
});

describe("leases (Kleppmann fencing)", () => {
  it("never revives a lost lease: a late heartbeat or end of an old attempt is fenced", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      const first = claim(world, MAC)!;
      expect([first.row.attempt, first.leaseUntil]).toEqual([1, NOW + LEASE_MS]);
      const graph = loadGraph(world.sql);
      const lease = { deliveryId: first.row.id, attempt: 1 };
      expect(world.engine.heartbeat(graph, MAC, { ...lease, checkpoint: { step: 1 } }, NOW + 1000)).toBe(
        "ok",
      );
      expect(world.engine.nextDue(NOW + 1000)).toBe(NOW + 1000 + LEASE_MS);
      // The lease runs out: by default the delivery waits for mac.
      const late = NOW + 1000 + LEASE_MS;
      expect(world.engine.tick(late, () => loadGraph(world.sql)).lost).toBe(1);
      expect(world.row(first.row.id)).toMatchObject({ state: "pending", place_id: MAC, lease_until: null });
      // The NATS +WPI bug: a heartbeat after the lease is gone is refused, and the row stays pending.
      expect(world.engine.heartbeat(graph, MAC, lease, late + 1)).toBe("fenced");
      expect(world.row(first.row.id)).toMatchObject({ state: "pending", lease_until: null });
      // pi may not take what waits for mac; mac takes it as attempt 2, with its checkpoint.
      expect(claim(world, PI, late + 1)).toBeNull();
      const second = claim(world, MAC, late + 1)!;
      expect(second.row.attempt).toBe(2);
      expect(JSON.parse(String(second.row.checkpoint))).toEqual({ step: 1 });
      expect(world.engine.complete(MAC, lease, { _tag: "ack" }, late + 2)).toBe("fenced");
      expect(world.engine.complete(PI, { ...lease, attempt: 2 }, { _tag: "ack" }, late + 2)).toBe("fenced");
      expect(world.engine.complete(MAC, { ...lease, attempt: 2 }, { _tag: "ack" }, late + 2)).toBe("ok");
      expect(world.row(first.row.id)["state"]).toBe("succeeded");
      expect(world.engine.heartbeat(graph, MAC, { ...lease, attempt: 2 }, late + 3)).toBe("fenced");
    }));

  it("onLost retry-elsewhere frees the delivery for another machine, and fail ends it", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["mac", "pi"], onLost: "retry-elsewhere" }, "elsewhere");
      world.subscribe({ onLost: "fail" }, "fail");
      world.publish({});
      expect(claim(world, MAC)?.sub.id).toBe("elsewhere");
      expect(claim(world, MAC)?.sub.id).toBe("fail");
      world.online.delete(MAC);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(world.rows().map((row) => [row["subscription_id"], row["state"], row["place_id"]])).toEqual([
        ["elsewhere", "pending", null],
        ["fail", "failed", MAC],
      ]);
      expect(claim(world, PI, NOW + LEASE_MS)?.sub.id).toBe("elsewhere");
    }));

  it("runs a priority list on the first online machine", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["pi", "mac"] });
      world.publish({});
      expect(claim(world, MAC)).toBeNull();
      world.online.delete(PI);
      expect(claim(world, MAC)).not.toBeNull();
    }));

  it("retries with backoff until the attempts are spent; a snooze spends none, and term dead-letters", () =>
    withWorld((world) => {
      world.subscribe({ retry: { maxAttempts: 2 } }, "retry");
      world.publish({});
      let at = NOW;
      const run = (outcome: Parameters<EventEngine["complete"]>[2]) => {
        const leased = claim(world, MAC, at)!;
        expect(
          world.engine.complete(MAC, { deliveryId: leased.row.id, attempt: leased.row.attempt }, outcome, at),
        ).toBe("ok");
        return world.row(leased.row.id);
      };
      expect(run({ _tag: "snooze", delay: 5000 })).toMatchObject({
        state: "pending",
        attempt: 1,
        snoozes: 1,
        next_at: at + 5000,
      });
      at += 5000;
      expect(run({ _tag: "retry" })).toMatchObject({
        state: "pending",
        attempt: 2,
        snoozes: 1,
        next_at: at + backoffMs(1),
      });
      at += backoffMs(1);
      expect(run({ _tag: "retry" })).toMatchObject({ state: "failed", attempt: 3 });

      world.subscribe({ handler: { kind: "command", run: "other" } }, "term");
      world.publish({}, at);
      expect(run({ _tag: "term", reason: "bad input" })).toMatchObject({ state: "dead", error: "bad input" });
    }));

  it("checks the subscriber again at every lease and heartbeat, so a revoked Wire stops the work at once", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      world.publish({});
      const running = claim(world, MAC)!;
      store.deleteWire(world.sql, "w-ana");
      const graph = loadGraph(world.sql);
      expect(
        world.engine.heartbeat(graph, MAC, { deliveryId: running.row.id, attempt: running.row.attempt }, NOW),
      ).toBe("canceled");
      expect(world.row(running.row.id)["state"]).toBe("dead");
      expect(claim(world, MAC)).toBeNull();
      expect(world.rows().map((row) => row["state"])).toEqual(["dead", "dead"]);
    }));

  it("records a racing exit without accepting a canceled owner's retry or checkpoint", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      const current = claim(world, MAC)!;
      const lease = { ...leaseOf(current), checkpoint: { step: 2 } };
      world.engine.cancel(current.row.id, NOW + 1, "cancel");
      expect(world.engine.complete(PI, lease, { _tag: "ack" }, NOW + 2)).toBe("fenced");
      expect(world.engine.replay(current.row.id, NOW + 2)).toBe(false);
      expect(world.engine.complete(MAC, lease, { _tag: "retry" }, NOW + 3)).toBe("fenced");
      expect(world.engine.delivery(current.row.id)?.view).toMatchObject({
        state: "canceled",
        executions: [{ ...current.execution, state: "retry", endedAt: NOW + 3 }],
      });
      expect(world.row(current.row.id)).toMatchObject({ checkpoint: null, next_at: null });
      expect(world.engine.takeEnded()).toEqual([]);
    }));

  it("replays a final delivery with fresh attempts and cancels an open one", () =>
    withWorld((world) => {
      world.subscribe({ retry: { maxAttempts: 1 } });
      world.publish({});
      const leased = claim(world, MAC)!;
      world.engine.complete(MAC, { deliveryId: leased.row.id, attempt: 1 }, { _tag: "retry" }, NOW);
      expect(world.row(leased.row.id)["state"]).toBe("failed");
      expect(world.engine.cancel(leased.row.id, NOW, "x")).toBe(false);
      expect(world.engine.replay(leased.row.id, NOW + 1)).toBe(true);
      expect(world.row(leased.row.id)).toMatchObject({
        state: "pending",
        attempt: 1,
        attempt_base: 1,
        snoozes: 0,
      });
      // The attempt count stays, so the old lease stays fenced; the new lease is attempt 2.
      expect(claim(world, MAC, NOW + 1)?.row.attempt).toBe(2);
      expect(world.engine.cancel(leased.row.id, NOW + 2, "no more")).toBe(true);
      expect(world.engine.replay(leased.row.id, NOW + 3)).toBe(false);
      const second = { deliveryId: leased.row.id, attempt: 2 };
      expect(world.engine.stopped(PI, second, NOW + 3)).toBe("fenced");
      expect(world.engine.stopped(MAC, second, NOW + 3)).toBe("ok");
      expect(world.engine.stopped(MAC, second, NOW + 4)).toBe("ok");
      expect(world.engine.delivery(leased.row.id)?.view.executions.map((each) => each.state)).toEqual([
        "failed",
        "canceled",
      ]);
      expect(world.engine.replay(leased.row.id, NOW + 2 + DELIVERIES_KEPT_MS)).toBe(true);
      expect(world.engine.tick(NOW + 3 + 2 * DELIVERIES_KEPT_MS, () => loadGraph(world.sql)).pruned).toBe(0);
    }));
});

describe("what a daemon reports", () => {
  it("names the machine events that a subscription of a card of the machine takes", () =>
    withWorld((world) => {
      expect(world.engine.subscribedEvents(loadGraph(world.sql), MAC)).toEqual([]);
      world.subscribe({ on: "service.crashed", where: { subject: "app" } });
      world.subscribe({ on: "place.wake", where: { subject: "pi" }, runOn: "pi" });
      world.subscribe({ on: "job.ended" });
      const graph = loadGraph(world.sql);
      expect(world.engine.subscribedEvents(graph, MAC)).toEqual(["service.crashed"]);
      expect(world.engine.subscribedEvents(graph, PI)).toEqual(["place.wake"]);
    }));
});

describe("offline triggers, reports, the edge runner and notify (events PR B)", () => {
  const login = {
    on: "place.login",
    where: { subject: MAC },
    handler: { kind: "command", run: "say hi" },
    offline: true,
  };
  /** A Member with one Wire on team. */
  const member = (world: World, id: string, wire: Record<string, unknown>) => {
    store.putMember(world.sql, {
      id,
      kind: "leaf",
      verifier: "person",
      externalId: `${id}@example.com`,
      body: {},
    });
    store.putWire(world.sql, {
      id: `w-${id}`,
      targetKind: "room",
      targetId: "team",
      who: id,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
      ...wire,
    });
    return id as MemberId;
  };

  it("lists the offline triggers that the subscriber holds now on the machine, with no passkey and no Ask", () =>
    withWorld((world) => {
      world.subscribe(login, "s-on");
      world.subscribe({ ...login, offline: undefined }, "s-online-only");
      world.subscribe({ ...login, where: { subject: { room: "team" } }, runOn: PI }, "s-pi");
      world.subscribe(login, "s-passkey", member(world, "bob", { needsPasskey: true }));
      world.subscribe(login, "s-ask", member(world, "cara", { asks: ANA }));
      world.subscribe(login, "s-no-exec", member(world, "dan", { ops: ["event:place.login"] }));
      const graph = loadGraph(world.sql);
      expect(world.engine.offlineTriggers(graph, MAC, NOW)).toEqual([
        {
          subscriptionId: "s-on",
          on: "place.login",
          subjects: [MAC],
          run: "say hi",
          maxAttempts: 4,
          timeoutMs: DEFAULT_HANDLER_TIMEOUT_MS,
          until: null,
        },
      ]);
      // A Room subject names the cards of the machine that it covers; runOn names pi only.
      expect(
        world.engine.offlineTriggers(graph, PI, NOW).map((each) => [each.subscriptionId, each.subjects]),
      ).toEqual([["s-pi", [PI]]]);
    }));

  it("ends an offline trigger when the last Wire that gives it ends, and never pushes one that has ended", () =>
    withWorld((world) => {
      const HOUR = 60 * 60_000;
      // fay holds the trigger through two timed Wires on team: it ends with the later one. A Wire of someone else
      // that ends sooner changes nothing.
      const fay = member(world, "fay", { endsAt: NOW + HOUR });
      store.putWire(world.sql, {
        id: "w-fay-later",
        targetKind: "room",
        targetId: "team",
        who: fay,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: NOW + 3 * HOUR,
      });
      member(world, "gil", { endsAt: NOW + HOUR / 2 });
      world.subscribe({ ...login, timeout: 60_000 }, "s-fay", fay);
      const graph = loadGraph(world.sql);
      expect(world.engine.offlineTriggers(graph, MAC, NOW)).toMatchObject([
        { subscriptionId: "s-fay", timeoutMs: 60_000, until: NOW + 3 * HOUR },
      ]);
      expect(world.engine.offlineTriggers(graph, MAC, NOW + 3 * HOUR)).toEqual([]);
    }));

  it("checks a bounded number of Wire ends for until, and ends a trigger too early rather than too late", () => {
    const ends = Array.from({ length: 100 }, (_, index) => NOW + (index + 1) * 1000);
    expect(triggerUntil(ends, (at) => at >= NOW + 5000)).toBe(NOW + 5000);
    expect(triggerUntil(ends.slice(0, 10), () => false)).toBeNull();
    expect(triggerUntil(ends, () => false)).toBe(ends[63]);
  });

  it("records each offline run once, refuses one that is no offline trigger of the caller, and dedupes the publish", () =>
    withWorld((world) => {
      world.subscribe(login, "s-on");
      world.subscribe({ ...login, offline: undefined }, "s-online-only");
      const graph = loadGraph(world.sql);
      const event = {
        id: "boot-1-login",
        type: "place.login" as const,
        subject: MAC,
        seq: 1,
        time: NOW - 60_000,
        data: { placeId: MAC, bootId: "boot-1" },
      };
      const run = {
        subscriptionId: "s-on",
        event,
        ok: false,
        error: "exit 2",
        attempts: 3,
        ranAt: NOW - 50_000,
      };
      expect(
        world.engine.report(
          graph,
          MAC,
          [
            run,
            { ...run, subscriptionId: "s-online-only" },
            { ...run, subscriptionId: "gone" },
            { ...run, event: { ...event, id: "other", data: { placeId: PI, bootId: "boot-1" } } },
          ],
          NOW,
        ),
      ).toEqual(["recorded", "refused", "refused", "refused"]);
      // pi runs no card of the subject, and a second report of the same run is a duplicate.
      expect(world.engine.report(graph, PI, [run], NOW)).toEqual(["refused"]);
      expect(world.engine.report(graph, MAC, [run], NOW)).toEqual(["duplicate"]);
      expect(
        world
          .rows()
          .map((row) => [
            row["subscription_id"],
            row["state"],
            row["attempt"],
            row["place_id"],
            row["error"],
          ]),
      ).toEqual([["s-on", "failed", 3, MAC, "exit 2"]]);
      // The machine publishes the event after its report: only the subscription that did not run it gets it.
      expect(world.publish({ ...event, source: `place:${MAC}` })).toEqual({ deliveries: 1, skipped: 1 });
      // The failed run is noted for a push to its subscriber.
      expect(world.engine.takeEnded()).toEqual([
        {
          deliveryId: expect.any(String),
          subscriptionId: "s-on",
          owner: ANA,
          type: "place.login",
          subject: MAC,
          state: "failed",
          name: "place.login",
          asked: false,
        },
      ]);
      world.subscribe({ ...login, handler: { kind: "command", run: "new callback" } }, "s-on");
      const [next] = world.engine.offlineTriggers(graph, MAC, NOW);
      expect(next!.subscriptionId).not.toBe(run.subscriptionId);
      const later = { ...run, event: { ...event, id: "boot-2-login" } };
      expect(
        world.engine.report(graph, MAC, [later, { ...later, subscriptionId: next!.subscriptionId }], NOW),
      ).toEqual(["refused", "recorded"]);
      store.putMeta(world.sql, "event_rows:2026-12-10", String(EVENT_ROWS_PER_DAY));
      expect(() =>
        world.engine.report(graph, MAC, [{ ...run, event: { ...event, id: "later" } }], NOW),
      ).toThrow(EventError);
    }));

  it("refuses a run that match does not take or whose subscriber lost the Wire, and pushes once per subscription", () =>
    withWorld((world) => {
      world.subscribe({ ...login, where: { subject: MAC, match: { bootId: "boot-1" } } }, "s-match");
      const run = (id: string, bootId: string) => ({
        subscriptionId: "s-match",
        event: {
          id,
          type: "place.login" as const,
          subject: MAC,
          seq: 1,
          time: NOW,
          data: { placeId: MAC, bootId },
        },
        ok: false,
        attempts: 1,
        ranAt: NOW,
      });
      const graph = loadGraph(world.sql);
      expect(
        world.engine.report(graph, MAC, [run("a", "boot-1"), run("b", "boot-1"), run("c", "boot-2")], NOW),
      ).toEqual(["recorded", "recorded", "refused"]);
      expect(world.engine.takeEnded()).toHaveLength(1);
      store.deleteWire(world.sql, "w-ana");
      expect(world.engine.report(loadGraph(world.sql), MAC, [run("d", "boot-1")], NOW)).toEqual(["refused"]);
    }));

  it("fences the credentials of a lease that ran out before the alarm swept it", () =>
    withWorld((world) => {
      world.subscribe({}, "s-command");
      world.publish({});
      const leased = claim(world, MAC)!;
      const lease = { deliveryId: leased.row.id, attempt: leased.row.attempt };
      expect(world.engine.held(MAC, lease, NOW)?.sub.id).toBe("s-command");
      expect(world.engine.held(MAC, lease, leased.leaseUntil)).toBeNull();
      expect(world.engine.held(PI, lease, NOW)).toBeNull();
    }));

  it("leases an op handler's delivery to place-edge only, and a machine handler's to a machine only", () =>
    withWorld((world) => {
      world.subscribe({ runOn: undefined, handler: { kind: "op", op: "files.delete", input: {} } }, "s-op");
      world.subscribe({}, "s-command");
      world.publish({});
      expect(claim(world, PLACE_EDGE_ID)?.sub.id).toBe("s-op");
      expect(claim(world, PLACE_EDGE_ID)).toBeNull();
      expect(claim(world, MAC)?.sub.id).toBe("s-command");
      expect(claim(world, MAC)).toBeNull();
    }));

  it("maps the answer of an op handler: done acks, an Ask or a refusal ends it, anything else retries", () => {
    expect(opHandlerOutcome({ ok: true, data: {} })).toEqual({ _tag: "ack" });
    expect(opHandlerOutcome({ ok: false, askId: "a1" as never })).toEqual({
      _tag: "term",
      reason: NEEDS_ASK,
    });
    expect(opHandlerOutcome({ ok: false, error: { code: "approval", message: NO_ASK_MESSAGE } })).toEqual({
      _tag: "term",
      reason: NEEDS_ASK,
    });
    expect(opHandlerOutcome({ ok: false, error: { code: "not-found", message: "No card x." } })).toEqual({
      _tag: "term",
      reason: "No card x.",
    });
    expect(opHandlerOutcome({ ok: false, error: { code: "offline", message: "mac is offline." } })).toEqual({
      _tag: "retry",
    });
    const lostReply = {
      code: "internal",
      message: "Check the Job before retrying.",
      unconfirmed: true,
    } as const;
    expect(opHandlerOutcome({ ok: false, error: lostReply })).toEqual({
      _tag: "term",
      reason: lostReply.message,
    });
    expect(opHandlerOutcome({ ok: false, error: { code: "internal", message: "boom" } })).toEqual({
      _tag: "retry",
    });
  });

  it("lets an op handler run only what an Active Site button may, and takes no field of a machine handler", () => {
    const base = {
      on: "job.ended",
      where: { subject: "app" },
      handler: { kind: "op", op: "files.delete", input: {} },
    } as SubscriptionSpec;
    expect(specProblem(base)).toBeNull();
    for (const op of [
      "wire.set",
      "card.set_data",
      "secrets.list",
      "subscriptions.create",
      "events.publish",
      "deliveries.replay",
    ])
      expect(specProblem({ ...base, handler: { kind: "op", op, input: {} } })).toContain(`may not run ${op}`);
    expect(specProblem({ ...base, runOn: "mac" })).toContain("takes no runOn");
    expect(specProblem({ ...base, secrets: ["vault" as CardId] })).toContain("takes no secrets");
    const command = { ...base, runOn: "mac", handler: { kind: "command", run: "x" } } as SubscriptionSpec;
    expect(specProblem({ ...command, offline: true })).toContain("offline is for");
    expect(specProblem({ ...command, on: "place.login", where: { subject: MAC }, offline: true })).toBeNull();
    // An offline run reads no secret, so a spec that asks for both is refused, never run without them.
    expect(
      specProblem({
        ...command,
        on: "place.login",
        where: { subject: MAC },
        offline: true,
        secrets: ["vault" as CardId],
      }),
    ).toContain("gets no secrets");
  });

  it("needs github.mint_token on the repo card of a recipe handler, which names a GitHub repo", () =>
    withWorld((world) => {
      const recipe = {
        on: "job.ended",
        where: { subject: "app" },
        runOn: "mac",
        handler: { kind: "recipe", repo: "repo", export: "onEnd" },
      } as SubscriptionSpec;
      store.putCard(world.sql, fixture("repo", { roomId: "team" }));
      expect(codeProblem(loadGraph(world.sql), ANA, recipe)).toContain("names no GitHub repo");
      store.putCard(
        world.sql,
        fixture("repo", { roomId: "team", capabilities: { repo: { repo: "acme/app", repoId: "1" } } }),
      );
      expect(subscriberProblem(loadGraph(world.sql), ANA, recipe, NOW, NOT_APPROVED)).toBeNull();
      // view on the repo card shows it, but reads no code.
      const eve = member(world, "eve", { ops: ["event:job.ended", "events.run"] });
      store.putWire(world.sql, {
        id: "w-eve-repo",
        targetKind: "card",
        targetId: "repo",
        who: eve,
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      expect(subscriberProblem(loadGraph(world.sql), eve, recipe, NOW, NOT_APPROVED)).toContain(
        "github.mint_token",
      );
    }));

  it("notes the end of a delivery for a push as notify asks: failures by default, never none, always also success", () =>
    withWorld((world) => {
      world.subscribe({}, "s-default");
      world.subscribe({ notify: "never" }, "s-never");
      world.subscribe({ notify: "always" }, "s-always");
      world.publish({});
      for (let leased = claim(world, MAC); leased !== null; leased = claim(world, MAC))
        world.engine.complete(
          MAC,
          { deliveryId: leased.row.id, attempt: leased.row.attempt },
          leased.sub.id === "s-always" ? { _tag: "ack" } : { _tag: "term", reason: "no" },
          NOW,
        );
      const ended = world.engine.takeEnded();
      expect(
        ended
          .map((each) => [world.row(each.deliveryId).subscription_id, each.state] as const)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ).toEqual([
        ["s-always", "succeeded"],
        ["s-default", "dead"],
      ]);
      expect(world.engine.takeEnded()).toEqual([]);
    }));

  it("wakes the machines that may run a due delivery, and none for an op handler or one not due yet", () =>
    withWorld((world) => {
      world.subscribe({}, "s-mac");
      world.subscribe({ runOn: undefined, handler: { kind: "op", op: "files.delete", input: {} } }, "s-op");
      world.subscribe({ runOn: PI, debounce: { period: 60_000 } }, "s-pi-later");
      world.publish({});
      const graph = () => loadGraph(world.sql);
      expect([...world.engine.wakePlaces(NOW, graph)]).toEqual([MAC]);
      expect([...world.engine.wakePlaces(NOW + 60_000, graph)].sort()).toEqual([MAC, PI]);
    }));
});

describe("the place sets that a daemon status keeps (K-635)", () => {
  it("follows each report, writes only a change, and keeps what a report does not name", () =>
    withWorld((world) => {
      const sets = () =>
        world.sql
          .exec<{ set_id: string }>(
            "SELECT set_id FROM member_edges WHERE member_id = 'leaf-mac' AND set_id LIKE 'place:%' ORDER BY set_id",
          )
          .toArray()
          .map((row) => row.set_id);
      world.sql.exec("INSERT INTO member_edges (set_id, member_id) VALUES ('place:gpu', 'leaf-mac')");
      expect(syncPlaceSets(world.sql, MAC, { os: "darwin arm64" })).toBe(true);
      expect(sets()).toEqual(["place:arch-arm64", "place:gpu", "place:os-macos"]);
      expect(syncPlaceSets(world.sql, MAC, { os: "darwin arm64" })).toBe(false);
      expect(syncPlaceSets(world.sql, MAC, { os: "linux arm64", docker: true, gpu: false })).toBe(true);
      expect(sets()).toEqual(["place:arch-arm64", "place:docker", "place:os-linux"]);
      expect(syncPlaceSets(world.sql, "nowhere", { os: "linux x64" })).toBe(false);
    }));
});

/** Narrows ana to `view` on the Room team and `control` on the machine mac alone. */
const onlyMac = (world: World) => {
  store.deleteWire(world.sql, "w-ana");
  const base = { who: ANA, ops: null, needsPasskey: false, asks: null, endsAt: null } as const;
  store.putWire(world.sql, { ...base, id: "w-view", targetKind: "room", targetId: "team", level: "view" });
  store.putWire(world.sql, { ...base, id: "w-mac", targetKind: "card", targetId: MAC, level: "control" });
};
const leaseOf = (claimed: NonNullable<ReturnType<typeof claim>>) => ({
  deliveryId: claimed.row.id,
  attempt: claimed.row.attempt,
});

describe("the review fixes of the engine", () => {
  it("runs a handler only on the machines where the subscriber holds events.run, and dead-letters when none is left", () =>
    withWorld((world) => {
      onlyMac(world);
      world.subscribe({ runOn: ["pi", "mac"] });
      world.publish({});
      // pi is first in the list and online, but ana cannot run there: it neither takes nor kills the delivery.
      expect(claim(world, PI)).toBeNull();
      expect(world.rows()[0]!["state"]).toBe("pending");
      expect(claim(world, MAC)).not.toBeNull();
      store.deleteWire(world.sql, "w-mac");
      expect(world.publish({}).deliveries).toBe(1);
      expect(world.rows()[1]).toMatchObject({ state: "dead" });
      expect(world.rows()[1]!.error).toContain("events.run on no machine");
    }));

  it("tells a subscriber with only a passkey Wire that deliveries need one with none", () =>
    withWorld((world) => {
      store.putWire(world.sql, { ...store.getWire(world.sql, "w-ana")!, needsPasskey: true });
      const problem = subscriberProblem(
        loadGraph(world.sql),
        ANA,
        {
          on: "job.ended",
          where: { subject: "app" as CardId },
          runOn: "mac",
          handler: { kind: "command", run: "x" },
        },
        NOW,
        NOT_APPROVED,
      );
      expect(problem).toContain("needs a passkey");
    }));

  it("reads only the deliveries of its own subscriptions, so a backlog of another machine never starves it", () =>
    withWorld((world) => {
      world.subscribe({ runOn: "pi" }, "pi-backlog");
      for (let each = 0; each < 60; each += 1) world.publish({ id: `p${each}` });
      world.subscribe({ runOn: "mac" }, "mac-work");
      world.publish({ id: "m1" }, NOW + 1);
      expect(claim(world, MAC, NOW + 1)?.sub.id).toBe("mac-work");
    }));

  it("writes a heartbeat only past half of its lease or with a checkpoint", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      const leased = claim(world, MAC)!;
      const graph = loadGraph(world.sql);
      const before = world.engine.rowsToday(NOW);
      expect(world.engine.heartbeat(graph, MAC, leaseOf(leased), NOW + 30_000)).toBe("ok");
      expect(world.engine.rowsToday(NOW)).toBe(before);
      expect(world.row(leased.row.id)["lease_until"]).toBe(NOW + LEASE_MS);
      expect(world.engine.heartbeat(graph, MAC, leaseOf(leased), NOW + 70_000)).toBe("ok");
      expect(world.row(leased.row.id)["lease_until"]).toBe(NOW + 70_000 + LEASE_MS);
      expect(world.engine.rowsToday(NOW)).toBeGreaterThan(before);
      // A fenced heartbeat stays fenced even while it would skip the write.
      expect(world.engine.heartbeat(graph, MAC, { ...leaseOf(leased), attempt: 9 }, NOW + 71_000)).toBe(
        "fenced",
      );
    }));

  it("caps snoozes and preserves a retry until the UTC budget reset", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      world.publish({});
      const first = claim(world, MAC)!;
      world.sql.exec(
        "UPDATE deliveries SET snoozes = ?, attempt = ? WHERE id = ?",
        MAX_SNOOZES,
        MAX_SNOOZES + 1,
        first.row.id,
      );
      const snoozed = { deliveryId: first.row.id, attempt: MAX_SNOOZES + 1 };
      expect(world.engine.complete(MAC, snoozed, { _tag: "snooze", delay: 10_000 }, NOW)).toBe("ok");
      expect(world.row(first.row.id)).toMatchObject({ state: "failed" });
      const second = claim(world, MAC)!;
      store.putMeta(world.sql, "event_rows:2026-12-10", String(EVENT_ROWS_PER_DAY));
      expect(world.engine.complete(MAC, leaseOf(second), { _tag: "retry" }, NOW)).toBe("ok");
      expect(world.engine.complete(MAC, leaseOf(second), { _tag: "ack" }, NOW)).toBe("fenced");
      const reset = Date.UTC(2026, 11, 11);
      expect(world.engine.nextDue(NOW + 60_000)).toBe(reset);
      expect(world.engine.wakePlaces(reset - 1, () => loadGraph(world.sql))).toEqual(new Set());
      expect(world.engine.wakePlaces(reset, () => loadGraph(world.sql))).toEqual(new Set([MAC]));
      expect(claim(world, MAC, reset)?.row.attempt).toBe(2);
      world.publish({}, NOW + 24 * 60 * 60_000);
      store.putMeta(world.sql, "event_rows:2026-12-11", String(EVENT_ROWS_PER_DAY));
      expect(claim(world, MAC, NOW + 24 * 60 * 60_000)).toBeNull();
    }));

  it("counts startTimeout from after a debounce, and ends it at the first lease", () =>
    withWorld((world) => {
      world.subscribe({ debounce: { period: 60_000 }, startTimeout: 30_000 });
      world.publish({});
      const id = world.rows()[0]!.id;
      expect(world.row(id)["start_by"]).toBe(NOW + 60_000 + 30_000);
      const leased = claim(world, MAC, NOW + 60_000)!;
      expect(world.row(id)["start_by"]).toBeNull();
      world.engine.complete(MAC, leaseOf(leased), { _tag: "retry", delay: 5_000 * 60 }, NOW + 60_000);
      // Long after the timeout, the retry stays.
      expect(world.engine.tick(NOW + 10 * 60_000, () => loadGraph(world.sql)).dropped).toBe(0);
      expect(world.row(id)["state"]).toBe("pending");
    }));

  it("gives waiting work to the machine that an edit names, also when another one had it", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["mac", "pi"] }, "s");
      world.publish({ id: "a" }, NOW - 2);
      world.publish({ id: "b" }, NOW - 1);
      claim(world, MAC);
      claim(world, MAC);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(world.rows().map((row) => [row["state"], row["place_id"]])).toEqual([
        ["pending", MAC],
        ["pending", MAC],
      ]);
      world.subscribe({ runOn: "pi" }, "s");
      expect(claim(world, MAC, NOW + LEASE_MS + 1)).toBeNull();
      expect(claim(world, PI, NOW + LEASE_MS + 1)?.row).toMatchObject({ event_id: "a", attempt: 2 });
    }));

  it("gives a delivery whose lease ran out under retry-elsewhere to another machine first", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["mac", "pi"], onLost: "retry-elsewhere" });
      world.publish({});
      claim(world, MAC);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(world.rows()[0]).toMatchObject({ state: "pending", place_id: null, last_place_id: MAC });
      expect(claim(world, MAC, NOW + LEASE_MS)).toBeNull();
      expect(claim(world, PI, NOW + LEASE_MS)?.row.attempt).toBe(2);
      expect(world.rows()[0]).toMatchObject({ last_place_id: null });
      world.engine.tick(NOW + 2 * LEASE_MS, () => loadGraph(world.sql));
      // With no other machine online, the one that lost it runs it again.
      world.online.delete(MAC);
      expect(claim(world, PI, NOW + 2 * LEASE_MS)?.row.attempt).toBe(3);
    }));

  it("replays no delivery that succeeded", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      const leased = claim(world, MAC)!;
      world.engine.complete(MAC, leaseOf(leased), { _tag: "ack" }, NOW);
      expect(world.engine.replay(leased.row.id, NOW + 1)).toBe(false);
    }));

  it("keeps the newest event for catchUp, and debounces no retry", () =>
    withWorld((world) => {
      world.subscribe({ catchUp: true }, "catch");
      world.online.clear();
      world.publish({ id: "old" });
      world.publish({ id: "new" });
      expect(world.rows().map((row) => row["event_id"])).toEqual(["new"]);

      world.online.add(MAC);
      world.subscribe({ debounce: { period: 60_000 } }, "debounce");
      world.publish({ id: "first" }, NOW + 1);
      const leased = world.engine.claim(loadGraph(world.sql), MAC, NOW + 60_001, world.isOnline)!;
      const retry = leased.sub.id === "debounce" ? leased : claim(world, MAC, NOW + 60_001)!;
      world.engine.complete(MAC, leaseOf(retry), { _tag: "retry", delay: 60_000 }, NOW + 60_001);
      world.publish({ id: "second" }, NOW + 60_002);
      const of = (id: string) => world.rows().find((row) => row["event_id"] === id)!;
      expect(of("first")["state"]).toBe("pending");
      expect(of("second")["state"]).toBe("pending");
    }));

  it("self-heals cached subscriptions deleted by a card delete trigger when the card id returns", () =>
    withWorld((world) => {
      world.subscribe({}, "sub-gone");
      expect(world.publish({ id: "e1" }).deliveries).toBe(1);
      // Simulate card delete trigger cascading into event_subscriptions without going through deleteSubscription.
      world.sql.exec("DELETE FROM cards WHERE id = 'app'");
      world.sql.exec(
        "INSERT INTO cards (id, place_id, room_id, name, icon, notes) VALUES ('app', ?, 'team', 'App', NULL, '')",
        MAC,
      );
      expect(world.publish({ id: "e2" })).toEqual({ deliveries: 0, skipped: 1 });
      expect(world.engine.allSubscriptions()).toEqual([]);
    }));

  it("does not starve a machine behind 50+ pending rows of higher-priority or unauthorized subscriptions", () =>
    withWorld((world) => {
      // Case A: 60 rows for [mac, pi] while mac is online, plus 1 row for pi alone.
      world.subscribe({ runOn: ["mac", "pi"] }, "mac-first");
      world.subscribe({ runOn: "pi" }, "pi-only");
      for (let i = 0; i < 60; i++) world.publish({ id: `m-${i}` }, NOW + i);
      const leased = claim(world, PI, NOW + 100);
      expect(leased).not.toBeNull();
      expect(leased!.sub.id).toBe("pi-only");
    }));

  it("resets the snooze count on replay while keeping attempt monotonic for fencing", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      const first = claim(world, MAC)!;
      world.sql.exec(
        "UPDATE deliveries SET snoozes = ?, attempt = ? WHERE id = ?",
        MAX_SNOOZES,
        MAX_SNOOZES + 1,
        first.row.id,
      );
      expect(
        world.engine.complete(
          MAC,
          { deliveryId: first.row.id, attempt: MAX_SNOOZES + 1 },
          { _tag: "snooze", delay: 10_000 },
          NOW,
        ),
      ).toBe("ok");
      expect(world.row(first.row.id)).toMatchObject({ state: "failed" });
      expect(world.engine.replay(first.row.id, NOW + 1)).toBe(true);
      expect(world.row(first.row.id)).toMatchObject({
        state: "pending",
        attempt: MAX_SNOOZES + 1,
        attempt_base: MAX_SNOOZES + 1,
        snoozes: 0,
      });
      const again = claim(world, MAC, NOW + 1)!;
      expect(again.row.attempt).toBe(MAX_SNOOZES + 2);
      expect(world.engine.complete(MAC, leaseOf(again), { _tag: "snooze", delay: 10_000 }, NOW + 2)).toBe(
        "ok",
      );
      expect(world.row(first.row.id)).toMatchObject({ state: "pending", snoozes: 1 });
    }));

  it("dead-letters pending rows when pinned machine loses events.run or unpinned runOn empties", () =>
    withWorld((world) => {
      // Pinned to mac, then subscriber loses events.run on mac (while keeping pi).
      world.subscribe({ runOn: ["mac", "pi"] }, "pinned");
      world.publish({ id: "p1" });
      claim(world, MAC);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(world.rows()[0]).toMatchObject({ state: "pending", place_id: MAC });
      // Remove the room wire on team and grant event:job.ended on app + events.run on pi only.
      store.deleteWire(world.sql, "w-ana");
      world.sql.exec(
        `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
         VALUES ('w-app', 'card', 'app', 'ana', 'view', '["event:job.ended"]', 0, NULL, NULL),
                ('w-pi', 'card', ?, 'ana', 'control', '["events.run"]', 0, NULL, NULL)`,
        PI,
      );
      const swept1 = world.engine.tick(NOW + LEASE_MS + 1, () => loadGraph(world.sql));
      expect(swept1.orphaned).toBe(1);
      expect(world.rows()[0]).toMatchObject({ state: "dead" });

      // Unpinned delivery whose runOn set becomes empty.
      world.sql.exec(
        "INSERT INTO members (id, kind, verifier, external_id, identity, body) VALUES ('s-empty', 'set', NULL, NULL, 0, '{\"name\":\"Temp\"}')",
      );
      world.sql.exec("INSERT INTO member_edges (set_id, member_id) VALUES ('s-empty', 'leaf-pi')");
      world.subscribe({ runOn: "s-empty", catchUp: true }, "unpinned");
      world.online.delete(PI);
      world.publish({ id: "u1", subject: "app" as CardId }, NOW + LEASE_MS + 2);
      // Empty the set, then tick.
      world.sql.exec("DELETE FROM member_edges WHERE set_id = 's-empty'");
      const swept2 = world.engine.tick(NOW + LEASE_MS + 3, () => loadGraph(world.sql));
      expect(swept2.orphaned).toBe(1);
      expect(world.rows().find((row) => row["event_id"] === "u1")).toMatchObject({ state: "dead" });
    }));
});

describe("a run about one item waits for its machine", () => {
  const row = (id: string): Partial<EventEnvelope> => ({
    id,
    type: "site.submitted",
    data: { collection: "orders", rowId: id },
  });
  const items = (spec: object = {}) => ({ on: "site.submitted", ...spec });
  const states = (world: World, sub: string) =>
    world
      .rows()
      .filter((each) => each.subscription_id === sub)
      .map((each) => [each["event_id"], each["state"]]);
  const drain = (world: World, now: number) => {
    const ran: unknown[] = [];
    for (let leased = claim(world, MAC, now); leased !== null; leased = claim(world, MAC, now)) {
      ran.push(leased.row.event_id);
      world.engine.complete(MAC, leaseOf(leased), { _tag: "ack" }, now);
    }
    return ran;
  };

  it("keeps one run for each item, oldest first, unless catchUp is false", () =>
    withWorld((world) => {
      world.subscribe(items(), "default");
      world.subscribe(items({ catchUp: true }), "catch");
      world.subscribe(items({ catchUp: false }), "skip");
      world.online.clear();
      // More than the pages of one claim, and written in no order of their ids.
      const ids = Array.from({ length: 70 }, (_, i) => `r${(i * 37) % 70}`);
      ids.forEach((id, i) => world.publish(row(id), NOW + i));
      expect(states(world, "skip")).toEqual([]);
      world.engine.deleteSubscription("catch", NOW + 100);
      expect(states(world, "catch")).toHaveLength(70);
      // A long time later the machine is back.
      const later = NOW + 40 * 86_400_000;
      expect(world.engine.tick(later, () => loadGraph(world.sql))).toMatchObject({ dropped: 0, orphaned: 0 });
      world.online.add(MAC);
      expect([...world.engine.wakePlaces(later, () => loadGraph(world.sql))]).toEqual([MAC]);
      expect(drain(world, later)).toEqual(ids);
    }));

  it("runs each of many items that came in the same millisecond once", () =>
    withWorld((world) => {
      world.subscribe(items());
      world.online.clear();
      const ids = Array.from({ length: 70 }, (_, i) => `r${i}`);
      for (const id of ids) world.publish(row(id));
      world.online.add(MAC);
      const ran = drain(world, NOW + 1);
      expect(ran).toHaveLength(ids.length);
      expect(new Set(ran)).toEqual(new Set(ids));
    }));

  it("walks past a busy key to the next one, over runs of the same millisecond", () =>
    withWorld((world) => {
      world.subscribe(items({ concurrency: { mode: "queue", limit: 1, key: "collection" } }));
      const of = (id: string, collection: string) => ({ ...row(id), data: { collection, rowId: id } });
      world.publish(of("busy", "a"), NOW - 1);
      expect(claim(world, MAC)?.row.event_id).toBe("busy");
      for (let i = 0; i < 70; i++) world.publish(of(`a${i}`, "a"));
      for (let i = 0; i < 5; i++) world.publish(of(`b${i}`, `b${i}`));
      const ran = Array.from({ length: 5 }, () => claim(world, MAC)?.row.event_id);
      expect(new Set(ran)).toEqual(new Set(["b0", "b1", "b2", "b3", "b4"]));
      expect(claim(world, MAC)).toBeNull();
    }));

  it("merges the backlogs of two subscriptions by age", () =>
    withWorld((world) => {
      world.subscribe(items(), "b");
      world.subscribe(items({ where: { subject: "app", match: { collection: "other" } } }), "a");
      world.online.clear();
      const ids = Array.from({ length: 30 }, (_, i) => `r${i}`);
      ids.forEach((id, i) =>
        world.publish(
          { ...row(id), data: { collection: i % 3 === 0 ? "other" : "orders", rowId: id } },
          NOW + i,
        ),
      );
      world.engine.deleteSubscription("b", NOW + 50);
      world.subscribe(items({ where: { subject: "app", match: { collection: "orders" } } }), "c");
      ids.forEach((id, i) =>
        world.publish(
          { ...row(`${id}-2`), data: { collection: i % 2 ? "other" : "orders", rowId: id } },
          NOW + 100 + i,
        ),
      );
      world.online.add(MAC);
      expect(drain(world, NOW + 1000)).toEqual([
        ...ids.filter((_, i) => i % 3 === 0),
        ...ids.map((id) => `${id}-2`),
      ]);
    }));

  it("counts startTimeout, debounce, throttle and concurrency as for every run", () =>
    withWorld((world) => {
      world.subscribe(items({ startTimeout: 60_000 }), "timeout");
      world.subscribe(items({ debounce: { period: 5000 } }), "debounce");
      world.subscribe(items({ throttle: { limit: 2, period: 60_000 } }), "throttle");
      world.subscribe(items({ concurrency: { mode: "drop", limit: 1 } }), "drop");
      world.subscribe(items({ concurrency: { mode: "cancel-previous" } }), "previous");
      world.subscribe(items({ concurrency: { mode: "queue", limit: 2 } }), "queue");
      world.online.clear();
      ["a", "b", "c"].forEach((id, i) => world.publish(row(id), NOW + i));
      expect(states(world, "debounce")).toEqual([
        ["a", "dropped"],
        ["b", "dropped"],
        ["c", "pending"],
      ]);
      expect(states(world, "throttle")).toEqual([
        ["a", "pending"],
        ["b", "pending"],
      ]);
      expect(states(world, "drop")).toEqual([["a", "pending"]]);
      expect(states(world, "previous")).toEqual([
        ["a", "canceled"],
        ["b", "canceled"],
        ["c", "pending"],
      ]);
      expect(world.engine.nextDue(NOW + 10_000)).toBe(NOW + 60_000);
      expect(world.engine.tick(NOW + 60_001, () => loadGraph(world.sql)).dropped).toBe(2);
      expect(states(world, "timeout")).toEqual([
        ["a", "dropped"],
        ["b", "dropped"],
        ["c", "pending"],
      ]);
      world.online.add(MAC);
      for (const id of ["timeout", "debounce", "throttle", "drop", "previous"])
        world.engine.deleteSubscription(id, NOW + 60_002);
      const first = claim(world, MAC, NOW + 60_003)!;
      expect(claim(world, MAC, NOW + 60_003)?.row.event_id).toBe("b");
      expect(claim(world, MAC, NOW + 60_003)).toBeNull();
      world.engine.complete(MAC, leaseOf(first), { _tag: "ack" }, NOW + 60_004);
      expect(claim(world, MAC, NOW + 60_004)?.row.event_id).toBe("c");
    }));

  it("ends the waiting runs of a subscriber who lost the machine", () =>
    withWorld((world) => {
      world.subscribe(items(), "waits");
      world.online.clear();
      world.publish(row("a"));
      world.publish(row("b"), NOW + 1);
      world.sql.exec("DELETE FROM wires WHERE id = 'w-ana'");
      world.sql.exec(
        `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
         VALUES ('w-app', 'card', 'app', 'ana', 'control', NULL, 0, NULL, NULL)`,
      );
      expect(world.engine.tick(NOW + 1, () => loadGraph(world.sql)).orphaned).toBe(2);
      expect(states(world, "waits")).toEqual([
        ["a", "dead"],
        ["b", "dead"],
      ]);
      expect(world.engine.nextDue(NOW + 1)).toBeNull();
    }));

  it("ends each waiting run of a subscriber who lost the event, on a machine or in kitshn", () =>
    withWorld((world) => {
      const op = { kind: "op", op: "files.delete", input: { cardId: "app", path: null } };
      world.subscribe(items(), "machine");
      world.subscribe(items({ runOn: undefined, handler: op, debounce: { period: 60_000 } }), "op");
      world.online.clear();
      world.publish(row("a"));
      world.sql.exec("DELETE FROM wires WHERE id = 'w-ana'");
      world.sql.exec(
        `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
         VALUES ('w-mac', 'card', 'mac', 'ana', 'control', NULL, 0, NULL, NULL)`,
      );
      expect(world.engine.tick(NOW + 1, () => loadGraph(world.sql)).orphaned).toBe(2);
      expect(world.rows().map((each) => each["state"])).toEqual(["dead", "dead"]);
    }));

  const waiting = (world: World, now: number, viewer = ANA, hidden: readonly CardId[] = []) =>
    world.engine.waitingRuns(
      world.sql,
      loadGraph(world.sql),
      viewer,
      now,
      world.isOnline,
      (id) => !hidden.includes(id),
    );

  it("tells the map which runs wait for which machines, and nothing once one is back", () =>
    withWorld((world) => {
      world.subscribe(items({ runOn: ["mac", "pi"] }), "any");
      world.publish(row("held"));
      // `mac` takes the run and gives it back for later, so that one waits for `mac` alone.
      world.engine.complete(MAC, leaseOf(claim(world, MAC)!), { _tag: "snooze", delay: 10_000 }, NOW);
      world.subscribe(items({ runOn: "pi" }), "pi-only");
      world.online.delete(PI);
      world.publish(row("b"), NOW + 5);
      const app = "app" as CardId;
      // `mac` may take the runs of the first subscription, so only those of the second one wait.
      expect(waiting(world, NOW + 5)).toEqual([{ cardId: app, machines: [PI], count: 1, since: NOW + 5 }]);
      world.online.clear();
      expect(waiting(world, NOW + 20_000)).toEqual([
        { cardId: app, machines: [MAC, PI], count: 1, since: NOW + 5 },
        { cardId: app, machines: [MAC], count: 1, since: NOW },
        { cardId: app, machines: [PI], count: 1, since: NOW + 5 },
      ]);
      world.online.add(MAC).add(PI);
      expect(waiting(world, NOW + 20_000)).toEqual([]);
    }));

  it("tells nobody that something waits for a machine that they may not see, or of a run that is not theirs", () =>
    withWorld((world) => {
      world.subscribe(items({ runOn: ["mac", "pi"] }));
      world.online.clear();
      world.publish(row("a"));
      expect(waiting(world, NOW)).toHaveLength(1);
      expect(waiting(world, NOW, ANA, [PI])).toEqual([]);
      expect(waiting(world, NOW, ANA, ["app" as CardId])).toEqual([]);
      const leaf = { kind: "leaf", verifier: "person", body: {} } as const;
      store.putMember(world.sql, { ...leaf, id: "bob", externalId: "bob@example.com" });
      store.putWire(world.sql, {
        id: "w-bob",
        targetKind: "room",
        targetId: "team",
        who: "bob",
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      expect(waiting(world, NOW, "bob" as MemberId)).toEqual([]);
    }));

  it("reads one row for the map while nothing waits, and at most a page of a long backlog", () =>
    withWorld((world) => {
      world.subscribe(items());
      const cost = () => {
        const read = trackSql(world.sql);
        const found = world.engine.waitingRuns(
          read.sql,
          loadGraph(world.sql),
          ANA,
          NOW + 1,
          world.isOnline,
          () => true,
        );
        return { found, rows: read.cost().rowsRead };
      };
      expect(cost().rows).toBeLessThanOrEqual(1);
      world.online.clear();
      for (let i = 0; i < WAITING_READ + 20; i++) world.publish(row(`r${i}`));
      const { found, rows } = cost();
      expect(found).toMatchObject([{ count: WAITING_READ, more: true }]);
      expect(rows).toBeLessThanOrEqual(2 * WAITING_READ + 5);
    }));

  it("says why a due run waits, unless the run has a reason of its own", () =>
    withWorld((world) => {
      const id = world.subscribe(items({ onLost: "wait-for-place" }));
      world.publish(row("lost"));
      claim(world, MAC);
      const later = NOW + LEASE_MS;
      world.engine.tick(later, () => loadGraph(world.sql));
      world.online.clear();
      world.publish(row("new"), later);
      const reasons = (now: number) =>
        Object.fromEntries(
          world.engine
            .deliveries([id], { limit: 10 })
            .map((each) => [
              each.event.id,
              waitsForMachine(
                loadGraph(world.sql),
                world.engine.subscription(id)!,
                each,
                now,
                world.isOnline,
                world.isOnline,
                NOT_APPROVED,
              ),
            ]),
        );
      expect(reasons(later)).toEqual({
        lost: null,
        new: expect.stringContaining("every machine is offline"),
      });
      // Not due yet, or a machine is back: nothing to say.
      expect(reasons(later - 1)).toEqual({ lost: null, new: null });
      world.online.add(MAC);
      expect(reasons(later)).toEqual({ lost: null, new: null });
    }));

  it("names the machine of a run that one machine holds, while another one is online", () =>
    withWorld((world) => {
      const id = world.subscribe(items({ runOn: ["mac", "pi"] }));
      world.publish(row("snoozed"));
      world.engine.complete(MAC, leaseOf(claim(world, MAC)!), { _tag: "snooze", delay: 10_000 }, NOW);
      const reason = () =>
        waitsForMachine(
          loadGraph(world.sql),
          world.engine.subscription(id)!,
          world.engine.deliveries([id], { limit: 1 })[0]!,
          NOW + 10_000,
          world.isOnline,
          world.isOnline,
          NOT_APPROVED,
        );
      expect(reason()).toBeNull();
      world.online.delete(MAC);
      expect(reason()).toBe("It waits because its machine is offline. It starts when that machine is back.");
    }));

  it("ends the runs of a machine that is gone, also behind a long backlog", () =>
    withWorld((world) => {
      world.subscribe(items({ runOn: ["mac", "pi"], concurrency: { mode: "queue", limit: 5 } }), "s");
      world.online.delete(MAC);
      world.publish(row("held"));
      claim(world, PI);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      world.online.clear();
      for (let i = 0; i < 250; i++) world.publish(row(`r${i}`), NOW - 1000 + i);
      world.sql.exec("DELETE FROM cards WHERE id = 'pi'");
      expect(world.engine.tick(NOW + LEASE_MS + 1, () => loadGraph(world.sql)).orphaned).toBe(1);
      expect(world.rows().find((each) => each["event_id"] === "held")).toMatchObject({
        state: "dead",
        error: expect.stringContaining("is gone"),
      });
    }));

  /** What SQLite does for `body`, on an engine that knows its subscriptions already. */
  const watch = (world: World, body: (engine: EventEngine) => unknown) => {
    const queries: { query: string; bindings: SqlStorageValue[] }[] = [];
    const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    const sql = new Proxy(world.sql, {
      get: (target, key) =>
        key === "exec"
          ? (query: string, ...bindings: SqlStorageValue[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              queries.push({ query, bindings });
              return cursor;
            }
          : (Reflect.get(target, key) as unknown),
    });
    const { storage } = world;
    const engine = new EventEngine({ sql, transactionSync: (run) => storage.transactionSync(run) });
    engine.allSubscriptions();
    cursors.length = 0;
    queries.length = 0;
    body(engine);
    return {
      read: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
      plans: queries
        .filter(({ query }) => /^\s*(SELECT|UPDATE)/.test(query))
        .flatMap(({ query, bindings }) =>
          world.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray(),
        )
        .map(({ detail }) => detail),
    };
  };
  const rowsRead = (world: World, body: (engine: EventEngine) => unknown) => watch(world, body).read;

  it("costs with 1,000 waiting files what it costs with ten", () =>
    withWorld((world) => {
      world.subscribe(items({ concurrency: { mode: "queue" } }), "s");
      world.subscribe(
        items({ runOn: ["mac", "pi"], where: { subject: "app", match: { collection: "x" } } }),
        "both",
      );
      world.online.clear();
      const later = NOW + 5000;
      const cost = () => {
        const graph = loadGraph(world.sql);
        return {
          alarm: rowsRead(world, (engine) => engine.tick(later, () => graph)),
          nextDue: rowsRead(world, (engine) => engine.nextDue(later)),
          wake: rowsRead(world, (engine) => engine.wakePlaces(later, () => graph)),
          otherMachine: rowsRead(world, (engine) => engine.claim(graph, PI, later, (place) => place === PI)),
        };
      };
      for (let i = 0; i < 10; i++) world.publish(row(`first${i}`));
      const ten = cost();
      for (let i = 0; i < 990; i++) world.publish(row(`r${i}`), NOW + i);
      expect(cost()).toEqual(ten);
      for (const [step, rows] of Object.entries(ten)) expect(rows, step).toBeLessThan(25);
      // The machine is back and holds the only room of the queue: the next claims skip the backlog.
      world.online.add(MAC);
      const graph = loadGraph(world.sql);
      const read = () => rowsRead(world, (engine) => engine.claim(graph, MAC, later, world.isOnline));
      expect(read()).toBeLessThan(40);
      expect(world.rows().filter((each) => each["state"] === "leased")).toHaveLength(1);
      expect(read()).toBeLessThan(40);
    }));

  const keyed: Record<string, readonly [spec: object, index: string]> = {
    "concurrency drop": [
      { concurrency: { mode: "drop", limit: 1, key: "rowId" } },
      "deliveries_concurrency (subscription_id=? AND concurrency_key=?)",
    ],
    "concurrency cancel-previous": [
      { concurrency: { mode: "cancel-previous", key: "rowId" } },
      "deliveries_concurrency (subscription_id=? AND concurrency_key=?)",
    ],
    debounce: [
      { debounce: { period: 1000, key: "rowId" } },
      "deliveries_debounce (subscription_id=? AND debounce_key=?)",
    ],
    throttle: [
      { throttle: { limit: 3, period: 86_400_000, key: "rowId" } },
      "deliveries_throttle (subscription_id=? AND throttle_key=? AND subscription_version=? AND created_at>?)",
    ],
  };
  for (const [name, [spec, index]] of Object.entries(keyed))
    it(`costs one more event the same behind 1,000 waiting files with a keyed ${name}`, () =>
      withWorld((world) => {
        world.subscribe(items(spec), "s");
        world.online.clear();
        const send = (id: string, rowId: string, now: number) =>
          watch(world, (engine) =>
            engine.publish(
              loadGraph(world.sql),
              {
                id,
                source: "kitshn",
                type: "site.submitted",
                v: 1,
                subject: "app" as CardId,
                time: now,
                seq: 0,
                causationId: null,
                depth: 0,
                data: { collection: "orders", rowId },
              },
              now,
              world.isOnline,
            ),
          );
        world.publish(row("first"));
        const other = send("other-1", "other-1", NOW + 1);
        const same = send("same-1", "first", NOW + 1);
        for (let i = 0; i < 1000; i++) world.publish(row(`r${i}`), NOW + 2 + i);
        const later = NOW + 2000;
        expect(send("other-2", "other-2", later).read).toBe(other.read);
        expect(send("same-2", "r7", later).read).toBe(same.read);
        expect(same.read).toBeLessThan(25);
        expect(
          same.plans.some((plan) => plan.includes(index)),
          same.plans.join("\n"),
        ).toBe(true);
      }));

  it("reads no more runs than its limit for a throttle that is full", () =>
    withWorld((world) => {
      world.subscribe(items({ throttle: { limit: 100, period: 86_400_000 } }), "s");
      world.online.clear();
      for (let i = 0; i < 300; i++) world.publish(row(`r${i}`), NOW + i);
      expect(world.rows()).toHaveLength(100);
      const read = rowsRead(world, (engine) =>
        engine.publish(
          loadGraph(world.sql),
          { ...JSON.parse(world.rows()[0]!["event"] as string), id: "more" } as EventEnvelope,
          NOW + 400,
          world.isOnline,
        ),
      );
      expect(read).toBeLessThan(110);
    }));

  it("looks past 100 runs of a busy key, and then leaves that subscription for the others", () =>
    withWorld((world) => {
      world.subscribe(items({ concurrency: { mode: "queue", limit: 1, key: "collection" } }), "keyed");
      const of = (id: string, collection: string) => ({ ...row(id), data: { collection, rowId: id } });
      for (let i = 0; i < 1000; i++) world.publish(of(`a${i}`, "a"), NOW + i);
      expect(claim(world, MAC, NOW + 2000)?.row.event_id).toBe("a0");
      const graph = loadGraph(world.sql);
      const read = rowsRead(world, (engine) =>
        expect(engine.claim(graph, MAC, NOW + 2000, world.isOnline)).toBeNull(),
      );
      expect(read).toBeLessThan(200);
      world.subscribe(items({ where: { subject: "app", match: { collection: "b" } } }), "other");
      world.publish(of("b", "b"), NOW + 1500);
      expect(claim(world, MAC, NOW + 2000)?.sub.id).toBe("other");
    }));

  it("adds its keys and indexes to a store of the version before", () =>
    withWorld(({ storage, sql }) => {
      const names = () =>
        sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'deliveries' AND name LIKE 'deliveries_%' ORDER BY name",
          )
          .toArray()
          .map(({ name }) => name);
      const now = names();
      for (const name of ["queue", "concurrency", "debounce", "throttle", "start_by"])
        sql.exec(`DROP INDEX deliveries_${name}`);
      sql.exec("ALTER TABLE deliveries DROP COLUMN debounce_key");
      sql.exec("ALTER TABLE deliveries DROP COLUMN throttle_key");
      sql.exec(
        "CREATE INDEX deliveries_subscription ON deliveries (subscription_id, state, concurrency_key)",
      );
      sql.exec("DELETE FROM meta WHERE key = 'v3_additions'");
      migrateV3(storage);
      expect(names()).toEqual(now);
      expect(now).not.toContain("deliveries_subscription");
      expect(sql.exec("SELECT debounce_key, throttle_key FROM deliveries").toArray()).toEqual([]);
    }));

  it("costs another machine nothing for the backlog of the one that goes first", () =>
    withWorld((world) => {
      world.subscribe(items({ runOn: ["mac", "pi"] }), "s");
      for (let i = 0; i < 300; i++) world.publish(row(`r${i}`), NOW + i);
      const graph = loadGraph(world.sql);
      const read = rowsRead(world, (engine) =>
        expect(engine.claim(graph, PI, NOW + 5000, world.isOnline)).toBeNull(),
      );
      expect(read).toBeLessThan(40);
    }));
});

describe("a claim with nothing to start", () => {
  const reads = (world: World) => {
    const { sql, cost } = trackSql(world.sql);
    const engine = new EventEngine({ sql, transactionSync: (run) => world.storage.transactionSync(run) });
    engine.allSubscriptions();
    const before = cost().rowsRead;
    expect(engine.claim(loadGraph(world.sql), MAC, NOW + LEASE_MS, world.isOnline)).toBeNull();
    return cost().rowsRead - before;
  };

  it("reads one row, however many subscriptions the machine has, also while another machine has work", () =>
    withWorld((world) => {
      for (let i = 0; i < 24; i++) world.subscribe({ on: "github.pushed" }, `other${i}`);
      world.subscribe({ runOn: "pi" }, "pi");
      expect(reads(world)).toBeLessThanOrEqual(1);
      // One run waits for its time, the other one for its machine.
      world.subscribe({ debounce: { period: 600_000 } }, "later");
      world.publish({ id: "e" });
      claim(world, PI);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(world.rows().map((each) => [each.subscription_id, each["place_id"]])).toEqual([
        ["later", null],
        ["pi", PI],
      ]);
      expect(reads(world)).toBeLessThanOrEqual(3);
    }));

  it("is idle for a machine while only kitshn itself has a run to do, and the other way round", () =>
    withWorld((world) => {
      const has = () => [MAC, PLACE_EDGE_ID].map((place) => [...world.engine.waiting(place, NOW)!]);
      world.subscribe({ runOn: undefined, handler: { kind: "op", op: "files.delete", input: {} } }, "op");
      world.publish({});
      expect(has()).toEqual([[], ["op"]]);
      claim(world, PLACE_EDGE_ID);
      world.subscribe({ on: "site.submitted" }, "command");
      world.publish({ type: "site.submitted", data: { collection: "orders", rowId: "1" } });
      expect(has()).toEqual([["command"], []]);
    }));

  it("finds, ends and leaves the same runs as a look at every subscription", () =>
    withWorld((world) => {
      const { sql, storage } = world;
      const bob = "bob" as MemberId;
      store.putMember(sql, {
        id: bob,
        kind: "leaf",
        verifier: "person",
        externalId: "bob@example.com",
        body: {},
      });
      const full = { targetKind: "room", targetId: "team", who: bob, level: "control", ops: null } as const;
      store.putWire(sql, { ...full, id: "w-bob", needsPasskey: false, asks: null, endsAt: null });
      world.subscribe({}, "mac");
      world.subscribe({ runOn: ["pi", "mac"], onLost: "retry-elsewhere" }, "either");
      world.subscribe({ concurrency: { mode: "queue" } }, "one-by-one");
      world.subscribe({ startTimeout: 30_000 }, "in-time");
      world.subscribe({ debounce: { period: 60_000 } }, "later");
      world.subscribe({ runOn: undefined, handler: { kind: "op", op: "files.delete", input: {} } }, "op");
      world.subscribe({}, "lost-its-share", bob);
      for (const id of ["a", "b"]) world.publish({ id });
      claim(world, PI);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(sql));
      world.publish({ id: "c" });
      store.deleteWire(sql, "w-bob");
      /** What each place starts one after the other, and what is in the table then. */
      const all = (only: string | null, now: number, waiting?: null) => {
        let result: unknown;
        const back = new Error("back");
        try {
          storage.transactionSync(() => {
            if (only !== null)
              sql.exec("DELETE FROM deliveries WHERE state = 'pending' AND subscription_id != ?", only);
            const engine = new EventEngine(storage);
            const started: unknown[] = [];
            for (const place of [MAC, PI, PLACE_EDGE_ID])
              for (;;) {
                const args = [loadGraph(sql), place, now, world.isOnline, true, world.isOnline] as const;
                const run = engine.claim(...args, world.isOnline, undefined, waiting);
                if (run === null) break;
                started.push([place, run.sub.id, run.row.event_id]);
              }
            result = { started, rows: world.rows() };
            throw back;
          });
        } catch (error) {
          if (error !== back) throw error;
        }
        return result as { started: unknown[]; rows: Delivery[] };
      };
      const started = new Set<string>();
      const ended = new Set<string>();
      // One by one, a claim knows what is due. With all of them there are too many, and it looks at every subscription.
      for (const only of [null, ...world.engine.allSubscriptions().map(({ id }) => id)])
        for (const now of [NOW + 1, NOW + 40_000, NOW + LEASE_MS + 60_000]) {
          const found = all(only, now);
          expect(found, `${only} at ${now}`).toEqual(all(only, now, null));
          if (only === null) expect(world.engine.waiting(MAC, now)).toBeNull();
          else {
            if (found.started.length > 0) started.add(only);
            if (found.rows.some(({ state }) => state === "dead")) ended.add(only);
          }
        }
      expect([...started].sort()).toEqual(["either", "in-time", "later", "mac", "one-by-one", "op"]);
      expect([...ended]).toEqual(["lost-its-share"]);
    }));
});

describe("a command as a Job", () => {
  const jobs = (world: World) =>
    world.sql
      .exec("SELECT id, card_id, place_id, state, exit_code, summary FROM jobs ORDER BY created_at, id")
      .toArray();
  const end = (world: World, run: NonNullable<ReturnType<typeof claim>>, how: RunEnd, now = NOW) =>
    world.engine.complete(run.row["place_id"] as CardId, leaseOf(run), how, now);
  const exited = (code: number | null, signal: string | null = null) => ({
    _tag: "exited" as const,
    code,
    signal,
  });

  it("starts with the lease as the Job of its attempt, on the card of the event, and ends with it", () =>
    withWorld((world) => {
      const recipe = { repo: "app", source: "ann/site", name: "notify" };
      world.subscribe({ recipe }, "s1");
      world.publish({});
      const run = claim(world, MAC)!;
      const id = `${run.row.id}_1`;
      const job = { id, card_id: "app", place_id: MAC };
      expect(jobs(world)).toEqual([{ ...job, state: "running", exit_code: null, summary: "notify" }]);
      const graph = loadGraph(world.sql);
      const shown = jobsFor(graph, "ana" as MemberId, NOW)(store.getJob(world.sql, id)!);
      expect(jobView(graph, shown)).toMatchObject({
        kind: "exec.run",
        caller: ANA,
        execution: { origin: "event", state: "running", log: "jobs.output" },
      });
      expect(world.engine.delivery(run.row.id)?.view.executions).toMatchObject([{ id, log: "jobs.output" }]);
      expect(world.engine.leasedJob(id)).toBe(true);
      expect(world.engine.takeJobs()).toEqual([id]);
      expect(end(world, run, exited(0))).toBe("ok");
      expect(jobs(world)).toMatchObject([{ id, state: "succeeded", exit_code: 0, summary: "notify" }]);
      expect(world.engine.leasedJob(id)).toBe(false);
      expect(world.engine.takeJobs()).toEqual([id]);
      // The rows of the Job count toward the day too.
      expect(world.engine.rowsToday(NOW)).toBeGreaterThan(2 * ROWS_PER_DELIVERY);
    }));

  it("gives each attempt a Job of its own, and a function of a recipe none", () =>
    withWorld((world) => {
      world.subscribe({ onLost: "retry-elsewhere", runOn: ["mac", "pi"] });
      world.publish({});
      const first = claim(world, MAC)!;
      // The machine lost its lease, so what it says later changes neither the delivery nor the Job.
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(end(world, first, exited(0), NOW + LEASE_MS)).toBe("fenced");
      const second = claim(world, PI, NOW + LEASE_MS)!;
      end(world, second, exited(3), NOW + LEASE_MS + 1);
      expect(jobs(world).map((job) => [job["place_id"], job["state"], job["exit_code"]])).toEqual([
        [MAC, "lost", null],
        [PI, "failed", 3],
      ]);
      expect(world.row(first.row.id)).toMatchObject({
        state: "pending",
        error: "The command ended with exit code 3.",
      });
      world.subscribe(
        {
          on: "job.ended",
          handler: { kind: "recipe", repo: "app", export: "ci", revision: SHA },
        },
        "recipe",
      );
      store.putCard(
        world.sql,
        fixture("app", {
          roomId: "team",
          placeId: MAC,
          capabilities: { workload: { driver: "compose" }, repo: { repo: "ann/site", repoId: "42" } },
        }),
      );
      world.sql.exec("DELETE FROM deliveries");
      world.publish({});
      expect(claim(world, MAC)?.sub.spec.handler.kind).toBe("command");
      expect(claim(world, MAC)?.sub.id).toBe("recipe");
      expect(jobs(world)).toHaveLength(3);
    }));

  it("stops with its delivery, waits for its machine to say so, and never runs elsewhere", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["mac", "pi"] }, "s1");
      world.publish({});
      const run = claim(world, MAC)!;
      const execution = () => jobExecution(store.getJob(world.sql, `${run.row.id}_1`)!).state;
      expect(world.engine.cancel(run.row.id, NOW, "stop")).toBe(true);
      expect(execution()).toBe("stopping");
      expect(claim(world, PI)).toBeNull();
      expect(end(world, run, exited(null, "KILL"))).toBe("fenced");
      expect(execution()).toBe("canceled");
      expect(world.row(run.row.id)["state"]).toBe("canceled");
      // An edit of the subscription stops a run the same way.
      world.publish({});
      const next = claim(world, MAC)!;
      world.subscribe({ runOn: ["mac"] }, "s1");
      expect(jobExecution(store.getJob(world.sql, `${next.row.id}_1`)!).state).toBe("stopping");
      expect(world.engine.stopped(MAC, leaseOf(next), NOW)).toBe("ok");
      expect(store.getJob(world.sql, `${next.row.id}_1`)?.state).toBe("canceled");
    }));

  it("ends a stopped run at the end of its lease when its machine never says so, and runs it again then", () =>
    withWorld((world) => {
      world.subscribe({}, "s1");
      world.publish({});
      // The machine never got the answer of this claim.
      const run = claim(world, MAC)!;
      const id = `${run.row.id}_1`;
      world.engine.cancel(run.row.id, NOW + 1000, "stop");
      expect(world.engine.nextDue(NOW + 1000)).toBe(NOW + LEASE_MS);
      expect(world.engine.delivery(run.row.id)?.view.nextAt).toBeNull();
      world.engine.tick(NOW + LEASE_MS - 1, () => loadGraph(world.sql));
      expect(store.getJob(world.sql, id)?.state).toBe("running");
      expect(world.engine.replay(run.row.id, NOW + 2000)).toBe(false);
      const restarted = new EventEngine(world.storage);
      restarted.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      expect(store.getJob(world.sql, id)).toMatchObject({ state: "canceled", endedAt: NOW + LEASE_MS });
      expect(restarted.delivery(run.row.id)?.view.executions).toMatchObject([{ state: "canceled" }]);
      expect(restarted.nextDue(NOW + LEASE_MS)).toBeNull();
      expect(world.engine.replay(run.row.id, NOW + LEASE_MS)).toBe(true);
      // A revoked right and an edit stop a run the same way.
      const second = claim(world, MAC, NOW + LEASE_MS)!;
      world.subscribe({ handler: { kind: "command", run: "other" } }, "s1");
      expect(world.engine.nextDue(NOW + LEASE_MS)).toBe(second.leaseUntil);
      world.publish({}, NOW + LEASE_MS);
      const third = claim(world, MAC, NOW + LEASE_MS)!;
      store.deleteWire(world.sql, "w-ana");
      world.engine.heartbeat(loadGraph(world.sql), MAC, leaseOf(third), NOW + LEASE_MS);
      world.engine.tick(NOW + 2 * LEASE_MS, () => loadGraph(world.sql));
      expect(jobs(world).map((job) => job["state"])).toEqual(["canceled", "canceled", "canceled"]);
    }));

  it("ends the Job of a run whose card goes", () =>
    withWorld((world) => {
      world.subscribe({});
      world.publish({});
      const run = claim(world, MAC)!;
      store.deleteCard(world.sql, "app");
      expect(world.rows()).toEqual([]);
      const job = store.getJob(world.sql, `${run.row.id}_1`);
      expect(job).toMatchObject({ state: "canceled", cardId: null });
      expect(job!.endedAt).toBeGreaterThan(NOW - 365 * 24 * 60 * 60_000);
      // One that ended before keeps its end.
      expect(world.engine.exited(`${run.row.id}_1`, { code: 0 }, NOW)).toBeNull();
    }));

  it("never starts its own subscription again with the end of its Job, and starts another one deeper", () =>
    withWorld((world) => {
      world.subscribe({}, "own");
      world.publish({});
      const run = claim(world, MAC)!;
      world.subscribe({ handler: { kind: "command", run: "other" } }, "other");
      const id = `${run.row.id}_1`;
      const cause = store.getJobCause(world.sql, id);
      expect(cause).toEqual({ deliveryId: run.row.id, depth: 0 });
      expect(world.publish({ id, causationId: run.row.id, depth: 1 })).toEqual({ deliveries: 1, skipped: 1 });
      expect(world.rows().find((row) => row["event_id"] === id)?.subscription_id).toBe("other");
    }));

  it("gives an event other than of GitHub to the next machine after exit 75, and tries again after a failure", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["mac", "pi"] });
      world.publish({});
      const first = claim(world, MAC)!;
      end(world, first, { ...exited(75), why: "this kitshn is too old for x.y" });
      const at = NOW + backoffMs(1);
      expect(world.row(first.row.id)).toMatchObject({
        state: "pending",
        next_at: at,
        place_id: null,
        error: "The machine gave it back: this kitshn is too old for x.y",
      });
      expect(claim(world, MAC, at)).toBeNull();
      const second = claim(world, PI, at)!;
      end(world, second, exited(1), at);
      expect(world.row(first.row.id)).toMatchObject({ state: "pending", place_id: PI });
      // "Not here" is no failure.
      expect(jobs(world).map((job) => [job["state"], job["exit_code"]])).toEqual([
        ["canceled", 75],
        ["failed", 1],
      ]);
    }));

  it("gives a machine no run until it can start a Job", () =>
    withWorld((world) => {
      world.subscribe({ runOn: ["mac", "pi"] }, "s1");
      world.publish({});
      const take = (place: CardId, updated: CardId[]) =>
        world.engine.claim(loadGraph(world.sql), place, NOW, world.isOnline, true, world.isOnline, (each) =>
          updated.includes(each),
        );
      expect(take(MAC, [PI])).toBeNull();
      const [row] = world.engine.deliveries(["s1"], { limit: 1 });
      const sub = world.engine.subscription("s1")!;
      const waits = (updated: CardId[]) =>
        waitsForMachine(
          loadGraph(world.sql),
          sub,
          row!,
          NOW,
          world.isOnline,
          (each) => updated.includes(each),
          NOT_APPROVED,
        );
      expect(waits([])).toContain("waits for an update");
      expect(waits([PI])).toBeNull();
      // mac is first in the list and online, but it does not count.
      expect(take(PI, [PI])).not.toBeNull();
    }));

  // ── A GitHub event ──
  const tagged = (id = "t1"): Partial<EventEnvelope> => ({
    id,
    type: "github.tagged",
    data: { repo: "ann/site", repoId: "42", tag: "v1", sha: SHA },
  });
  const strand = (world: World, now = NOW) =>
    world.engine.endStranded(now, () => loadGraph(world.sql), world.isOnline);
  const build = (world: World, spec: object = {}, id?: string) =>
    world.subscribe(
      {
        on: "github.tagged",
        runOn: ["mac", "pi"],
        handler: { kind: "command", run: "make" },
        ...spec,
      },
      id,
    );

  it("takes any exit but 0 and 75 as the result, and never builds the same commit again", () =>
    withWorld((world) => {
      build(world);
      for (const [id, how, error] of [
        ["t1", exited(3), "The command ended with exit code 3."],
        ["t2", exited(null, "SEGV"), "The command ended by the signal SEGV."],
        [
          "t3",
          { ...exited(null, "KILL"), timedOut: true },
          "The run took longer than its timeout, so it was stopped.",
        ],
      ] as const) {
        world.publish(tagged(id));
        const run = claim(world, MAC)!;
        end(world, run, how);
        expect(world.row(run.row.id)).toMatchObject({ state: "failed", error, next_at: null });
        expect(claim(world, PI, NOW + 86_000_000)).toBeNull();
        expect(world.engine.takeEnded()).toHaveLength(1);
      }
    }));

  it("gives each machine one chance: one that says 75, cannot start it or is gone loses it to the next", () =>
    withWorld((world) => {
      build(world);
      world.publish(tagged());
      const first = claim(world, MAC)!;
      expect(end(world, first, exited(75))).toBe("ok");
      // The answer got lost, so mac says it again. Another end of the same attempt stays fenced.
      const again75 = new EventEngine(world.storage);
      expect(again75.complete(MAC, leaseOf(first), exited(75), NOW)).toBe("ok");
      expect(again75.complete(MAC, leaseOf(first), exited(0), NOW)).toBe("fenced");
      expect(again75.complete(PI, leaseOf(first), exited(75), NOW)).toBe("fenced");
      // At once, and never back to mac, also while no other machine is online.
      expect(claim(world, MAC)).toBeNull();
      expect(claim(world, PI)?.row.id).toBe(first.row.id);
      strand(world);
      expect(world.row(first.row.id)["state"]).toBe("leased");
      const late = NOW + LEASE_MS;
      world.engine.tick(late, () => loadGraph(world.sql));
      expect(world.row(first.row.id)).toMatchObject({ state: "pending", place_id: null });
      expect(claim(world, MAC, late)).toBeNull();
      expect(claim(world, PI, late)).toBeNull();
      expect(world.engine.takeEnded()).toEqual([]);
      strand(world, late);
      expect(world.row(first.row.id)).toMatchObject({
        state: "failed",
        error:
          "No machine is left that can run it. mac gave it back (exit 75). pi did not answer for 2 minutes.",
      });
      expect(world.engine.takeEnded()).toMatchObject([{ deliveryId: first.row.id, state: "failed" }]);
      // pi comes back and says that it built it. kitshn already said that nobody did.
      expect(world.engine.complete(PI, { deliveryId: first.row.id, attempt: 2 }, exited(0), late)).toBe(
        "fenced",
      );
      // Running it again gives each machine a new chance.
      const second = again(world, first.row.id, late);
      expect(world.row(first.row.id)["state"]).toBe("failed");
      const next = claim(world, MAC, late)!;
      expect(next.row).toMatchObject({ id: second, attempt: 1 });
      end(world, next, { _tag: "not-started", reason: "git fetch failed: no network." }, late);
      expect(world.row(second).error).toBe("mac could not start it: git fetch failed: no network.");
      // Whoever sees the app reads its Jobs, and only who controls it reads the reason.
      expect(jobs(world).at(-1)).toMatchObject({
        state: "canceled",
        summary: "github.tagged: it did not start. The Events of the card say why.",
      });
      world.online.delete(PI);
      strand(world, late);
      expect(world.row(second)).toMatchObject({
        state: "failed",
        error: expect.stringContaining("no network. pi is offline."),
      });
    }));

  it("gives the other machines their chance after one of runOn is gone, and still refuses a new subscription", () =>
    withWorld((world) => {
      build(world);
      world.publish(tagged());
      const first = claim(world, MAC)!;
      store.putCard(
        world.sql,
        fixture("app", { roomId: "team", capabilities: { workload: { repoId: "42" } } }),
      );
      store.deleteMember(world.sql, "leaf-mac");
      store.deleteCard(world.sql, MAC);
      world.online.delete(MAC);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      strand(world, NOW + LEASE_MS);
      expect(claim(world, PI, NOW + LEASE_MS)?.row.id).toBe(first.row.id);
      const spec = world.engine.allSubscriptions()[0]!.spec;
      expect(runOnProblem(loadGraph(world.sql), spec)).toContain('No Member or machine is named "mac"');
      // All of them must hold it: without one, none does.
      const both = { ...spec, runOn: { allOf: ["mac", "pi"] } } as SubscriptionSpec;
      expect(subscriberProblem(loadGraph(world.sql), ANA, both, NOW, NOT_APPROVED)).toContain("runOn");
    }));

  it("reads a long queue neither for a machine of lower priority nor for the runs without a machine", () =>
    withWorld((world) => {
      build(world);
      for (let index = 0; index < 200; index++) world.publish(tagged(`t${index}`));
      const first = claim(world, MAC)!;
      const cost = (call: (engine: EventEngine) => unknown) => {
        const spy = vi.spyOn(world.sql, "exec");
        call(world.engine);
        const read = spy.mock.results.reduce(
          (sum, { value }) => sum + ((value as SqlStorageCursor<never> | undefined)?.rowsRead ?? 0),
          0,
        );
        spy.mockRestore();
        return read;
      };
      const graph = loadGraph(world.sql);
      expect(cost((engine) => expect(engine.claim(graph, PI, NOW, world.isOnline)).toBeNull())).toBeLessThan(
        20,
      );
      expect(cost((engine) => engine.endStranded(NOW, () => graph, world.isOnline))).toBeLessThan(10);
      // The run that mac gave back comes first, before 199 others that wait for mac.
      end(world, first, exited(75));
      expect(
        cost((engine) => expect(engine.claim(graph, PI, NOW, world.isOnline)?.row.id).toBe(first.row.id)),
      ).toBeLessThan(40);
    }));

  it("waits with catchUp for a machine that is offline, and ends when the last right goes", () =>
    withWorld((world) => {
      build(world, { catchUp: true });
      world.publish(tagged());
      const run = claim(world, MAC)!;
      end(world, run, exited(75));
      world.online.delete(PI);
      strand(world);
      expect(world.row(run.row.id)["state"]).toBe("pending");
      onlyMac(world);
      store.putWire(world.sql, {
        id: "w-app",
        targetKind: "card",
        targetId: "app",
        who: ANA,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      strand(world);
      expect(world.row(run.row.id)["state"]).toBe("failed");
    }));

  it("gives the machine that holds the run a read token of the repo of the event", () =>
    withWorld(async (world) => {
      store.putCard(
        world.sql,
        fixture("app", { roomId: "team", capabilities: { repo: { repo: "ann/site", repoId: "42" } } }),
      );
      build(world, { files: ["*.dmg"] });
      world.publish(tagged());
      const run = claim(world, MAC)!;
      const asked: unknown[] = [];
      let meanwhile = () => {};
      const credentials = (place: string, release = false) =>
        runEventOp(
          world.storage,
          subscriberCaller(`leaf-${place}` as MemberId),
          "deliveries.credentials",
          { ...leaseOf(run), ...(release && { release }) },
          NOW,
          {
            askKey: new Uint8Array(32),
            events: {
              engine: world.engine,
              isOnline: world.isOnline,
              runAs: async (member, op, input) => {
                asked.push([member, op, input]);
                meanwhile();
                return {
                  result: { ok: true, data: { token: "t0k", expiresAt: "x", repo: "ann/site" } },
                  events: [],
                };
              },
            },
          },
        );
      world.sql.exec("UPDATE deliveries SET lease_until = ?", Date.now() + LEASE_MS);
      expect((await credentials("mac")).result).toMatchObject({
        ok: true,
        data: { secrets: {}, repo: { fullName: "ann/site", token: "t0k" } },
      });
      expect(asked).toEqual([[ANA, "github.mint_token", { cardId: "app", permission: "read" }]]);
      await expect(credentials("pi")).rejects.toThrow("Fenced");
      // Somebody links the card to another repository, once while GitHub makes the token and once before that.
      const link = () => {
        const repo = { repo: "ann/other", repoId: "43" };
        store.putCard(world.sql, fixture("app", { roomId: "team", capabilities: { repo } }));
      };
      meanwhile = link;
      const other = "app belongs to another repository now, and this event is from ann/site";
      for (const release of [false, true]) await expect(credentials("mac", release)).rejects.toThrow(other);
      expect(asked).toHaveLength(2);
    }));

  it("hands out no key that changes how programs start, and says which one it is", () =>
    withWorld(async (world) => {
      const capabilities = { repo: { repo: "ann/site", repoId: "42" } };
      store.putCard(world.sql, fixture("app", { roomId: "team", capabilities }));
      build(world, { secrets: ["app"] });
      world.publish(tagged());
      const run = claim(world, MAC)!;
      world.sql.exec("UPDATE deliveries SET lease_until = ?", Date.now() + LEASE_MS);
      let values: Record<string, string> = {};
      const token = { token: "t0k", expiresAt: "x", repo: "ann/site" };
      const credentials = () =>
        runEventOp(
          world.storage,
          subscriberCaller("leaf-mac" as MemberId),
          "deliveries.credentials",
          leaseOf(run),
          NOW,
          {
            askKey: new Uint8Array(32),
            events: {
              engine: world.engine,
              isOnline: world.isOnline,
              runAs: async (_member, op) => {
                const data = op === "secrets.inject" ? { values, secretKeys: Object.keys(values) } : token;
                return { result: { ok: true, data }, events: [] };
              },
            },
          },
        );
      values = { GIT_TOKEN: "one", NODE_ENV: "test" };
      expect((await credentials()).result).toMatchObject({ ok: true, data: { secrets: values } });
      values = { ...values, BASH_ENV: "two" };
      await expect(credentials()).rejects.toThrow("The key BASH_ENV of app changes how programs start");
    }));

  it("ends with the release of its files, or as failed when they are not in it", () =>
    withWorld((world) => {
      build(world, { files: ["release/*.dmg"] });
      const release = {
        url: "https://github.com/ann/site/releases/tag/v1",
        files: [{ name: "app.dmg", size: 9 }],
      };
      const problem = "The build passed, but release/*.dmg found no file.";
      for (const [id, how, state, error] of [
        ["t1", { ...exited(0), release }, "succeeded", null],
        ["t2", { ...exited(0), release: { problem } }, "failed", problem],
        ["t3", exited(0), "failed", expect.stringContaining("did not say what became of the files")],
        ["t4", exited(3), "failed", "The command ended with exit code 3."],
      ] as const) {
        world.publish(tagged(id));
        const run = claim(world, MAC)!;
        expect(end(world, run, how)).toBe("ok");
        const { view } = world.engine.delivery(run.row.id)!;
        expect(view).toMatchObject({ state, error });
        expect(view.release).toEqual(state === "succeeded" ? release : undefined);
        const job = jobs(world).find((each) => each["id"] === `${run.row.id}_1`)!;
        expect(job).toMatchObject({ state, exit_code: how.code });
        if (error === problem) expect(job["summary"]).toBe(`github.tagged: ${problem}`);
        // The same commit gives the same files, so no other machine builds it.
        expect(claim(world, PI)).toBeNull();
      }
    }));

  const moved = (id: string, tag = "v1"): Partial<EventEnvelope> => ({
    ...tagged(id),
    data: { repo: "ann/site", repoId: "42", tag, sha: id.padEnd(40, "0") },
  });
  const files = ["release/*.dmg"];

  it("puts the files of one tag into its release one run at a time, and the newest event wins", () =>
    withWorld((world) => {
      build(world, { files });
      world.publish(moved("a1"));
      const old = claim(world, MAC)!;
      world.publish(moved("a2"));
      const beat = () => world.engine.heartbeat(loadGraph(world.sql), MAC, leaseOf(old), NOW);
      expect(beat()).toBe("canceled");
      // Another tag has another release.
      world.publish(moved("b1", "v2"));
      expect(claim(world, MAC)?.row.event).toContain('"v2"');
      // The old run can be in the middle of an upload until its machine says that it is gone.
      expect(claim(world, MAC)).toBeNull();
      expect(world.engine.stopped(MAC, leaseOf(old), NOW)).toBe("ok");
      const newest = claim(world, MAC)!;
      expect(newest.row.event_id).toBe("a2");
      // The run that a person starts is the newest one, and it waits for the older one too.
      const second = again(world, old.row.id, NOW);
      expect(world.row(newest.row.id)["state"]).toBe("canceled");
      expect(claim(world, MAC)).toBeNull();
      expect(world.engine.stopped(MAC, leaseOf(newest), NOW)).toBe("ok");
      expect(claim(world, MAC)?.row).toMatchObject({ id: second, event: expect.stringContaining('"a10') });
    }));

  it("waits for the workflow of the same tag too, and so does a run that a person starts", () =>
    withWorld((world) => {
      build(world, { files, fallback: "build.yml" });
      world.online.clear();
      world.publish(moved("a1"));
      const old = claim(world, PLACE_EDGE_ID)!;
      world.online.add(MAC);
      world.publish(moved("a2"), NOW + 1);
      expect(world.row(old.row.id)["state"]).toBe("canceled");
      expect(claim(world, MAC, NOW + 1)).toBeNull();
      expect(world.engine.stopped(PLACE_EDGE_ID, leaseOf(old), NOW + 2)).toBe("ok");
      const newest = claim(world, MAC, NOW + 2)!;
      expect(newest.row.event_id).toBe("a2");
      const second = again(world, old.row.id, NOW + 3);
      expect(world.row(second)["concurrency_key"]).toBe(newest.row["concurrency_key"]);
      // So the next event of the tag stops it.
      world.publish(moved("a3"), NOW + 4);
      expect([newest.row.id, second].map((id) => world.row(id)["state"])).toEqual(["canceled", "canceled"]);
    }));

  it("waits for a run that never answers only as long as its lease", () =>
    withWorld((world) => {
      build(world, { files });
      world.publish(moved("a1"));
      claim(world, MAC);
      world.publish(moved("a2"));
      const later = NOW + LEASE_MS;
      world.engine.tick(later - 1, () => loadGraph(world.sql));
      expect(claim(world, MAC, later - 1)).toBeNull();
      world.engine.tick(later, () => loadGraph(world.sql));
      expect(claim(world, MAC, later)?.row.event_id).toBe("a2");
    }));

  it("keeps the concurrency of the recipe, unless two commits of a tag could write at once", () =>
    withWorld((world) => {
      build(world, { files, concurrency: { mode: "queue", limit: 5 } });
      world.publish(moved("a1"));
      const first = claim(world, MAC)!;
      world.publish(moved("a2"));
      expect(world.row(first.row.id)["state"]).toBe("leased");
      expect(claim(world, MAC)).toBeNull();
      end(world, first, exited(1));
      expect(claim(world, MAC)?.row.event_id).toBe("a2");
      const spec = { ...world.engine.allSubscriptions()[0]!.spec };
      const keyed = (key: string) =>
        specProblem({ ...spec, concurrency: { mode: "queue", key } } as SubscriptionSpec);
      expect(keyed("sha")).toContain("Two commits of one tag");
      expect(["tag", "repo"].map(keyed)).toEqual([null, null]);
      const { files: _, ...plain } = spec;
      expect(specProblem({ ...plain, concurrency: { mode: "drop", key: "sha" } })).toBeNull();
    }));

  it("gives a stopped run with files one end, whatever its command said before", () =>
    withWorld((world) => {
      const url = "https://github.com/ann/site/releases/tag/v1";
      const all = { ...exited(0), release: { url, files: [{ name: "app.dmg", size: 9 }] } };
      build(world, { files }, "s");
      const ends = {
        t1: (run: ReturnType<typeof claim> & object) => end(world, run, all),
        t2: (run: ReturnType<typeof claim> & object) => world.engine.stopped(MAC, leaseOf(run), NOW),
      };
      for (const [id, finish] of Object.entries(ends)) {
        world.publish(tagged(id));
        const run = claim(world, MAC)!;
        const jobId = `${run.row.id}_1`;
        world.engine.cancel(run.row.id, NOW, "stop");
        // The machine sends the exit again after a cut. It may still upload.
        expect(world.engine.exited(jobId, { code: 0 }, NOW)).toBe("leased");
        expect(store.getJob(world.sql, jobId)?.state).toBe("running");
        finish(run);
        expect(store.getJob(world.sql, jobId)?.state).toBe("canceled");
        expect(world.engine.delivery(run.row.id)?.view).toMatchObject({
          state: "canceled",
          executions: [{ state: "canceled" }],
        });
        expect(world.engine.delivery(run.row.id)?.view.executions[0]).not.toHaveProperty("publishes");
      }
      // Without files, the exit is the end.
      build(world, {}, "s");
      world.publish(tagged("t3"));
      const plain = claim(world, MAC)!;
      world.engine.cancel(plain.row.id, NOW, "stop");
      expect(world.engine.exited(`${plain.row.id}_1`, { code: 0 }, NOW)).toBe("ended");
    }));

  it("takes files only for a command of a tag, and only inside the checkout", () =>
    withWorld(() => {
      const spec = {
        on: "github.tagged",
        where: { subject: "app" },
        runOn: "mac",
        handler: { kind: "command", run: "make" },
        files: ["release/**/*.dmg", "release/latest..yml"],
      } as const;
      const problem = (extra: object = {}) =>
        specProblem({ ...spec, ...extra } as unknown as SubscriptionSpec);
      expect(problem()).toBeNull();
      for (const other of [{ on: "github.pushed" }, { on: "github.pr_synced" }, { on: "job.ended" }])
        expect(problem(other)).toContain("only a build of github.tagged takes them");
      expect(problem({ handler: { kind: "op", op: "job.run", input: {} }, runOn: undefined })).toContain(
        "it takes no files",
      );
      for (const file of ["../secret", "release/../../x", "/etc/passwd", "C:/x", "release\\..\\x"])
        expect(problem({ files: [file] })).toContain(`${file} leaves the checkout`);
    }));

  it("needs the token of the repo, and takes no keys for a pull request, no retry and no onLost", () =>
    withWorld((world) => {
      const spec = {
        on: "github.tagged",
        where: { subject: "app" },
        runOn: "mac",
        handler: { kind: "command", run: "make" },
      } as const;
      const problem = (extra: object) => specProblem({ ...spec, ...extra } as SubscriptionSpec);
      expect(problem({ secrets: ["vault"] })).toBeNull();
      expect(problem({ on: "github.pr_synced", secrets: ["vault"] })).toContain("gets no keys");
      expect(problem({ retry: { maxAttempts: 2 } })).toContain("takes no retry");
      expect(problem({ onLost: "fail" })).toContain("takes no onLost");
      expect(problem({ on: "job.ended", retry: { maxAttempts: 2 }, onLost: "fail" })).toBeNull();
      const lacks = () =>
        subscriberProblem(loadGraph(world.sql), ANA, spec as SubscriptionSpec, NOW, NOT_APPROVED);
      expect(lacks()).toBeNull();
      const wire = store.getWire(world.sql, "w-ana")!;
      store.putWire(world.sql, { ...wire, ops: ["event:github.tagged", "events.run"] });
      expect(lacks()).toContain("github.mint_token");
      // The right to run any command there does not start a build, and the right to start one runs no command.
      store.putWire(world.sql, { ...wire, ops: ["event:github.tagged", "github.mint_token", "exec.run"] });
      expect(lacks()).toContain("events.run on no machine");
      store.putWire(world.sql, { ...wire, ops: ["event:github.tagged", "github.mint_token", "events.run"] });
      expect(lacks()).toBeNull();
    }));
});

describe("an edit of a subscription that builds no commit", () => {
  const fn = (revision: string) => ({ kind: "recipe", repo: "app", export: "sweep", revision });
  const [A, B] = ["a", "b"].map((each) => fn(each.repeat(40)));
  const OTHER = { handler: { kind: "command", run: "other" } };
  const beat = (world: World, lease: NonNullable<ReturnType<typeof claim>>, checkpoint?: unknown) =>
    world.engine.heartbeat(
      loadGraph(world.sql),
      MAC,
      { ...leaseOf(lease), ...(checkpoint ? { checkpoint } : {}) },
      NOW,
    );
  /** One run goes on, and one waits. */
  const open = (world: World, spec: Readonly<Record<string, unknown>> = {}) => {
    const id = world.subscribe(spec);
    world.publish({}, NOW - 2);
    world.publish({}, NOW - 1);
    const lease = claim(world, MAC)!;
    const waits = world.rows().find((row) => row.id !== lease.row.id)!.id;
    return { lease, waits, edit: (more: object) => world.subscribe({ ...spec, ...more }, id) };
  };

  it("lets a run finish with the code and the limits that it started with, and what waits gets the new ones", () =>
    withWorld((world) => {
      const { lease, waits, edit } = open(world, { handler: A });
      edit({ handler: B, timeout: 60_000 });
      expect(beat(world, lease, { done: 3 })).toBe("ok");
      expect(claim(world, MAC)).toMatchObject({ row: { id: waits, attempt: 1 }, target: { handler: B } });
      // The next try runs the new code, which may not know what the old one kept.
      world.engine.complete(MAC, leaseOf(lease), { _tag: "retry", delay: 1000 }, NOW);
      expect(claim(world, MAC, NOW + 1000)).toMatchObject({
        row: { id: lease.row.id, attempt: 2, checkpoint: null },
        target: { handler: B },
      });
    }));

  it("keeps the checkpoint when only a limit changed", () =>
    withWorld((world) => {
      const { lease, edit } = open(world, { handler: A });
      expect(beat(world, lease, { done: 3 })).toBe("ok");
      edit({ timeout: 60_000, retry: { maxAttempts: 9 }, notify: "never" });
      world.engine.complete(MAC, leaseOf(lease), { _tag: "retry", delay: 1000 }, NOW);
      claim(world, MAC);
      expect(claim(world, MAC, NOW + 1000)?.row).toMatchObject({ attempt: 2, checkpoint: '{"done":3}' });
    }));

  it.each<[string, object]>([
    ["another command", OTHER],
    ["other keys", { secrets: ["vault"] }],
    ["another kind of handler", { handler: A }],
    ["another machine", { runOn: "pi" }],
  ])("ends what runs and moves what waits: %s", (_what, more) =>
    withWorld((world) => {
      store.putCard(world.sql, fixture("vault", { roomId: "team" }));
      const { lease, waits, edit } = open(world);
      edit(more);
      const error = "The settings of this subscription changed.";
      expect(world.row(lease.row.id)).toMatchObject({ state: "canceled", error });
      expect(beat(world, lease)).toBe("canceled");
      expect(world.row(waits)).toMatchObject({ state: "pending", error: null, subscription_version: 2 });
      const place = "runOn" in more ? PI : MAC;
      if (place === PI) expect(claim(world, MAC)).toBeNull();
      const next = claim(world, place)!;
      expect(next.row.id).toBe(waits);
      if ("handler" in more) expect(next.target).toMatchObject({ handler: more.handler });
    }),
  );

  it("moves a run between a machine and kitshn itself", () =>
    withWorld((world) => {
      const { waits, edit } = open(world);
      edit({ runOn: undefined, handler: { kind: "op", op: "card.get", input: { cardId: "app" } } });
      expect(claim(world, MAC)).toBeNull();
      expect(claim(world, PLACE_EDGE_ID as CardId)?.row).toMatchObject({ id: waits, target: "edge-op" });
    }));

  it("counts the tries on, also for a run between two of them", () =>
    withWorld((world) => {
      const { lease, edit } = open(world, { retry: { maxAttempts: 2 } });
      world.engine.complete(MAC, leaseOf(lease), { _tag: "retry", delay: 1000 }, NOW);
      edit(OTHER);
      claim(world, MAC);
      const second = claim(world, MAC, NOW + 1000)!;
      expect(second.row).toMatchObject({ id: lease.row.id, attempt: 2 });
      world.engine.complete(MAC, leaseOf(second), { _tag: "retry", delay: 1000 }, NOW + 1000);
      expect(world.row(lease.row.id)["state"]).toBe("failed");
    }));

  it("ends what waits when the filter does not take it any more, and says so", () =>
    withWorld((world) => {
      const { waits, edit } = open(world);
      edit({ where: { subject: "app", match: { state: "succeeded" } } });
      expect(world.row(waits)).toMatchObject({
        state: "canceled",
        error: "The settings of this subscription changed, and it does not take this event any more.",
      });
      expect(claim(world, MAC)).toBeNull();
    }));

  it("asks for the rights of the new version, at the next heartbeat and at the claim", () =>
    withWorld((world) => {
      const { lease, waits, edit } = open(world);
      edit({ timeout: 60_000 });
      expect(beat(world, lease)).toBe("ok");
      store.deleteWire(world.sql, "w-ana");
      expect(beat(world, lease)).toBe("canceled");
      expect(claim(world, MAC)).toBeNull();
      expect(world.row(waits)["state"]).toBe("dead");
    }));

  it("ends all of it with the subscription", () =>
    withWorld((world) => {
      const { lease, edit } = open(world);
      const id = edit({ timeout: 60_000 });
      world.engine.deleteSubscription(id, NOW);
      expect(world.rows().map(({ state }) => state)).toEqual(["canceled", "canceled"]);
      expect(beat(world, lease)).toBe("canceled");
    }));

  it("never runs two at once in a queue of one", () =>
    withWorld((world) => {
      const id = world.subscribe({ concurrency: { mode: "queue" } });
      world.publish({}, NOW - 2);
      world.publish({}, NOW - 1);
      const old = claim(world, MAC)!;
      expect(claim(world, MAC)).toBeNull();
      world.subscribe({ concurrency: { mode: "queue" }, ...OTHER }, id);
      expect(claim(world, MAC)).toBeNull();
      world.engine.stopped(MAC, leaseOf(old), NOW);
      expect(claim(world, MAC)).not.toBeNull();
    }));

  it.each([false, true])("leaves a try to the machine that it waits for, edited: %s", (edited) =>
    withWorld((world) => {
      const id = world.subscribe({ runOn: ["mac", "pi"] });
      world.publish({});
      claim(world, MAC);
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      world.online.delete(MAC);
      expect(claim(world, PI, NOW + LEASE_MS)).toBeNull();
      if (edited) world.subscribe({ runOn: ["mac", "pi"], concurrency: { mode: "queue" } }, id);
      expect(claim(world, PI, NOW + LEASE_MS)).toBeNull();
    }),
  );

  it.each([{ timeout: 60_000 }, { concurrency: { mode: "queue" } }, { startTimeout: 60_000 }])(
    "keeps the checkpoint while the handler is the same: %j",
    (more) =>
      withWorld((world) => {
        const id = world.subscribe({ handler: A });
        world.publish({});
        const lease = claim(world, MAC)!;
        world.engine.complete(
          MAC,
          { ...leaseOf(lease), checkpoint: { done: 3 } },
          { _tag: "retry", delay: 1000 },
          NOW,
        );
        world.subscribe({ handler: A, ...more }, id);
        expect(claim(world, MAC, NOW + 1000)?.row.checkpoint).toBe('{"done":3}');
      }),
  );

  it.each([false, true])("starts nothing for a card that left the Room, edited: %s", (edited) =>
    withWorld((world) => {
      const spec = { where: { subject: { room: "team" } } };
      const id = world.subscribe(spec);
      world.publish({});
      store.putRoom(world.sql, { id: "attic", parentRoomId: null, name: "attic" });
      store.putCard(
        world.sql,
        fixture("app", {
          roomId: "attic",
          placeId: MAC,
          capabilities: { workload: { driver: "compose", repoId: "42" } },
        }),
      );
      expect(world.publish({})).toMatchObject({ deliveries: 0 });
      if (edited) world.subscribe({ ...spec, ...OTHER }, id);
      expect(claim(world, MAC)).toBeNull();
    }),
  );

  it("counts what moved for the new concurrency", () =>
    withWorld((world) => {
      const id = world.subscribe({ concurrency: { mode: "queue" } });
      for (const [at, state] of ["failed", "failed", "succeeded"].entries()) {
        const data = { jobId: "j", kind: "deploy", state, exitCode: 1, placeId: MAC };
        world.publish({ data: data as never }, NOW - 3 + at);
      }
      world.subscribe({ concurrency: { mode: "cancel-previous", key: "state" } }, id);
      const states = () => world.rows().map(({ state }) => state);
      // The older one of the two with the same key makes room.
      expect(states()).toEqual(["canceled", "pending", "pending"]);
      world.publish({});
      expect(states()).toEqual(["canceled", "canceled", "pending", "pending"]);
    }));
});

describe("a run that no machine takes", () => {
  const tagged = (id = "t-1", tag = "v1"): Partial<EventEnvelope> => ({
    id,
    type: "github.tagged",
    data: { repo: "ann/site", repoId: "42", tag, sha: SHA },
  });
  const pull = (trusted: boolean, fork: boolean, id: string): Partial<EventEnvelope> => ({
    id,
    type: "github.pr_synced",
    data: {
      repo: "ann/site",
      repoId: "42",
      pr: 7,
      action: "synchronize",
      baseRef: "main",
      headRef: "feature",
      headSha: SHA,
      author: "eve",
      fork,
      trusted,
    },
  });
  const build = (world: World, more: object = {}, id = "build") =>
    world.subscribe(
      { on: "github.tagged", runOn: ["mac", "pi"], handler: { kind: "command", run: "make" }, ...more },
      id,
    );
  const FALLBACK = { fallback: "build.yml" };
  const only = (world: World) => {
    const [row, ...more] = world.rows();
    expect(more).toEqual([]);
    return row!;
  };
  const told = (world: World, id: string) => checkView(world.sql, id)?.title;
  const exited = (code: number) => ({ _tag: "exited", code, signal: null }) as const;
  const end = (world: World, run: NonNullable<ReturnType<typeof claim>>, how: RunEnd, now = NOW) =>
    world.engine.complete(MAC, leaseOf(run), how, now);
  const giveBack = (world: World, place: CardId, now = NOW) => {
    const run = claim(world, place, now)!;
    world.engine.complete(place, leaseOf(run), exited(75), now);
    world.engine.endStranded(now, () => loadGraph(world.sql), world.isOnline);
  };
  const tick = (world: World, now: number) => world.engine.tick(now, () => loadGraph(world.sql));

  it("goes to GitHub Actions at once while every machine is offline, as a Job that no machine takes", () =>
    withWorld((world) => {
      build(world, FALLBACK);
      world.online.clear();
      world.publish(tagged());
      const { id } = only(world);
      expect(told(world, id)).toBe("GitHub Actions takes over");
      world.online.add(MAC);
      expect(claim(world, MAC)).toBeNull();
      const run = claim(world, PLACE_EDGE_ID)!;
      expect(run.target).toEqual({ kind: "edge-fallback", workflow: "build.yml" });
      expect(store.getJob(world.sql, `${id}_1`)).toMatchObject({
        placeId: PLACE_EDGE_ID,
        cardId: "app",
        state: "running",
        summary: "github.tagged on GitHub Actions",
      });
      expect(claim(world, PLACE_EDGE_ID)).toBeNull();
      // A GitHub that is down for a day ends nothing.
      tick(world, NOW + 24 * 60 * 60_000);
      expect(only(world)["state"]).toBe("leased");
      world.engine.endWorkflow(id, "failed", "Failed on GitHub Actions.", NOW + 5000);
      expect(only(world)).toMatchObject({ state: "failed", error: "Failed on GitHub Actions." });
      expect(store.getJob(world.sql, `${id}_1`)).toMatchObject({ state: "failed", endedAt: NOW + 5000 });
    }));

  it("knows why nobody took it yet", () =>
    withWorld((world) => {
      build(world);
      world.publish(tagged());
      const { id } = only(world);
      const heard = new Map<CardId, number>([
        [MAC, NOW],
        [PI, NOW],
      ]);
      const why = (now = NOW) =>
        runWait(
          world.sql,
          loadGraph(world.sql),
          world.engine,
          id,
          now,
          world.isOnline,
          (place) => heard.get(place) ?? null,
        );
      expect(why()).toBeNull();
      // One ping is late.
      expect(why(NOW + 50_000)).toBe("silent");
      // Nobody knows when it last spoke.
      heard.delete(MAC);
      expect(why(NOW + 50_000)).toBeNull();
      const lease = (place: CardId) =>
        world.sql.exec(
          `INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, lease_until, target, place_id, depth, created_at, updated_at)
           SELECT ?1, subscription_id, 'other', ?1, event, 'leased', 9e12, target, ?2, 0, 1, 1 FROM deliveries WHERE id = ?3`,
          `busy-${place}`,
          place,
          id,
        );
      lease(MAC);
      expect(why()).toBeNull();
      lease(PI);
      expect(why()).toBe("busy");
      world.online.clear();
      expect(why()).toBe("nobody");
      world.engine.cancel(id, NOW, "x");
      expect(why()).toBeNull();
    }));

  it("ends as failed without a fallback, with a check that says why", () =>
    withWorld((world) => {
      build(world);
      world.online.clear();
      world.publish(tagged());
      const row = only(world);
      expect(row).toMatchObject({ state: "failed", error: "No machine is online that can run it." });
      expect(told(world, row.id)).toBe("Not checked");
      expect(world.engine.takeEnded()).toMatchObject([{ deliveryId: row.id, state: "failed" }]);
    }));

  it("goes to GitHub Actions when no machine starts it within five minutes", () =>
    withWorld((world) => {
      build(world, FALLBACK);
      world.publish(tagged());
      expect(world.engine.nextDue(NOW)).toBe(NOW + FALLBACK_AFTER_MS);
      tick(world, NOW + FALLBACK_AFTER_MS - 1);
      expect(only(world)["target"]).toBe("machine");
      tick(world, NOW + FALLBACK_AFTER_MS);
      expect(only(world)).toMatchObject({ target: "edge-fallback", state: "pending" });
      expect(claim(world, MAC, NOW + FALLBACK_AFTER_MS)).toBeNull();
      expect(claim(world, PLACE_EDGE_ID, NOW + FALLBACK_AFTER_MS)).not.toBeNull();
    }));

  const why = (said: string) => ({ _tag: "exited", code: 75, signal: null, why: said }) as const;

  it("builds with a function under the rules of a command, also on a machine without Bun and Node", () =>
    withWorld((world) => {
      const handler = { kind: "recipe", repo: "app", export: "build", revision: SHA };
      build(world, { handler, files: ["*.zip"] });
      world.publish(tagged());
      // It says so, and gives the run to the next one. A function of any other event is not offered to it.
      const mac = world.engine.claim(loadGraph(world.sql), MAC, NOW, world.isOnline, "missing", () => false)!;
      expect(mac.execution).toMatchObject({ log: "jobs.output", revision: SHA });
      expect(store.getJob(world.sql, `${mac.row.id}_1`)?.state).toBe("running");
      world.engine.complete(MAC, leaseOf(mac), { _tag: "not-started", reason: "No Bun." }, NOW);
      expect(claim(world, MAC)).toBeNull();
      const pi = claim(world, PI)!;
      const threw = { _tag: "exited", code: 1, signal: null, why: "no Xcode" } as const;
      world.engine.complete(PI, leaseOf(pi), threw, NOW);
      expect(only(world)).toMatchObject({ state: "failed", error: "The build failed: no Xcode" });
      // The check says only what a commit may show to everybody.
      expect(told(world, pi.row.id)).toBe("Failed with exit code 1");
      const spec = { ...world.engine.allSubscriptions()[0]!.spec, fallback: "build.yml" };
      expect(specProblem(spec)).toBeNull();
      expect(specProblem({ ...spec, retry: { maxAttempts: 2 } })).toContain("takes no retry");
      expect(specProblem({ ...spec, on: "job.ended" })).toContain("so only a build of github.tagged");
    }));

  it("says why each machine gave it back: with its name to who controls the card, without it on the commit", () =>
    withWorld((world) => {
      build(world);
      world.publish(tagged());
      world.engine.complete(MAC, leaseOf(claim(world, MAC)!), why("on battery."), NOW);
      expect(only(world)["error"]).toBe("mac gave it back: on battery.");
      world.engine.complete(PI, leaseOf(claim(world, PI)!), why("no Xcode"), NOW);
      world.engine.endStranded(NOW, () => loadGraph(world.sql), world.isOnline);
      const { view } = world.engine.delivery(only(world).id)!;
      expect(view).toMatchObject({
        state: "failed",
        error: "No machine is left that can run it. mac gave it back: on battery. pi gave it back: no Xcode.",
      });
      expect(view.executions[0]).not.toHaveProperty("why");
    }));

  it("keeps why no machine built it after GitHub Actions did", () =>
    withWorld((world) => {
      const ends = [
        ["succeeded", null, "mac gave it back: on battery."],
        ["failed", "Failed on GitHub Actions.", "mac gave it back: on battery. Failed on GitHub Actions."],
      ] as const;
      build(world, { ...FALLBACK, runOn: "mac" }, "s");
      for (const [state, error, says] of ends) {
        world.publish(tagged(state));
        const run = claim(world, MAC)!;
        world.engine.complete(MAC, leaseOf(run), why("on battery"), NOW);
        world.engine.endStranded(NOW, () => loadGraph(world.sql), world.isOnline);
        claim(world, PLACE_EDGE_ID);
        world.engine.endWorkflow(run.row.id, state, error, NOW);
        expect(world.row(run.row.id)).toMatchObject({ state, error: says });
      }
    }));

  it.each<[string, object, boolean]>([
    ["is offline", { catchUp: true, concurrency: { mode: "queue" } }, false],
    ["does not ask", { concurrency: { mode: "queue" } }, true],
    [
      "does not ask, for the release of a tag",
      { files: ["*.dmg"], concurrency: { mode: "queue", limit: 5 } },
      true,
    ],
  ])("holds a newer build only with a fallback, when the next machine %s", (_how, spec, online) =>
    withWorld((world) => {
      for (const [id, more] of [
        ["without", {}],
        ["with", FALLBACK],
      ] as const) {
        const sub = build(world, { ...spec, ...more }, id);
        if (!online) world.online.delete(PI);
        world.publish(tagged(`${id}-1`));
        giveBack(world, MAC);
        world.publish(tagged(`${id}-2`), NOW + 1000);
        const newer = claim(world, MAC, NOW + 2000);
        // Nothing but the fallback ends the wait of the older build.
        expect(newer?.row.event_id, id).toBe(id === "with" ? undefined : "without-2");
        if (newer !== null) end(world, newer, exited(0), NOW + 3000);
        world.sql.exec("DELETE FROM event_subscriptions WHERE id = ?", sub);
        world.engine.invalidate();
      }
    }),
  );

  it("goes there after each machine gave it back or was lost, and never after the command failed", () =>
    withWorld((world) => {
      build(world, FALLBACK);
      world.publish(tagged());
      giveBack(world, MAC);
      expect(only(world)["target"]).toBe("machine");
      // The machine that is left gets five minutes too.
      expect(only(world)["start_by"]).toBe(NOW + FALLBACK_AFTER_MS);
      claim(world, PI);
      tick(world, NOW + LEASE_MS);
      world.engine.endStranded(NOW + LEASE_MS, () => loadGraph(world.sql), world.isOnline);
      expect(only(world)).toMatchObject({ target: "edge-fallback", state: "pending", attempt: 2 });
      expect(claim(world, PLACE_EDGE_ID, NOW + LEASE_MS)?.row.attempt).toBe(3);

      world.publish(tagged("t-2"));
      const failed = claim(world, MAC)!;
      world.engine.complete(MAC, leaseOf(failed), { _tag: "exited", code: 1, signal: null }, NOW);
      world.engine.endStranded(NOW, () => loadGraph(world.sql), world.isOnline);
      expect(world.row(failed.row.id)).toMatchObject({ target: "machine", state: "failed" });
      expect(told(world, failed.row.id)).toBe("Failed with exit code 1");
    }));

  it("starts no fallback for a run that a newer one replaced, and stops one that runs", () =>
    withWorld((world) => {
      build(world, { ...FALLBACK, concurrency: { mode: "cancel-previous" } });
      world.publish(tagged("t-1"), NOW);
      world.online.clear();
      world.publish(tagged("t-2"), NOW + 1);
      const first = world.rows()[0]!;
      expect(first).toMatchObject({ state: "canceled", target: "machine" });
      expect(told(world, first.id)).toBe("Cancelled");
      const second = claim(world, PLACE_EDGE_ID, NOW + 1)!;
      world.publish(tagged("t-3"), NOW + 2);
      expect(world.row(second.row.id)["state"]).toBe("canceled");
      expect(claim(world, PLACE_EDGE_ID, NOW + 2)?.row.event_id).toBe("t-3");
      // The workflow still runs until GitHub took the stop.
      expect(again(world, second.row.id, NOW + 3)).toContain("still stops");
      world.engine.stopped(PLACE_EDGE_ID, leaseOf(second), NOW + 3);
      const newest = again(world, second.row.id, NOW + 3);
      expect(world.row(newest)).toMatchObject({ target: "edge-fallback", state: "pending" });
      // It is the newest run now, and it stopped the one of the newer event.
      expect(world.rows().map(({ state }) => state)).toEqual(["canceled", "canceled", "canceled", "pending"]);
    }));

  it("builds a commit again as the subscription says now, also one that passed, and with every machine", () =>
    withWorld((world) => {
      build(world);
      world.publish(tagged());
      giveBack(world, MAC);
      const run = claim(world, PI)!;
      world.engine.complete(PI, leaseOf(run), { _tag: "exited", code: 0, signal: null }, NOW);
      expect(only(world)["state"]).toBe("succeeded");
      build(world, { timeout: 60_000 });
      const second = again(world, run.row.id, NOW + 1, "k-1");
      // The same call once more starts none.
      expect(again(world, run.row.id, NOW + 1, "k-1")).toContain("runs again already");
      expect(claim(world, MAC, NOW + 1)).toMatchObject({
        row: { id: second, attempt: 1 },
        sub: { spec: { timeout: 60_000 } },
      });
      // The first run keeps its end, its check and its log.
      expect(world.row(run.row.id)["state"]).toBe("succeeded");
      expect(told(world, run.row.id)).toBe("Passed");
      expect(again(world, second, NOW + 1)).toContain("only one that ended");
      world.engine.complete(MAC, { deliveryId: second, attempt: 1 }, exited(1), NOW + 2);
      // Without a machine it fails as visibly as the first time.
      world.online.clear();
      const third = again(world, second, NOW + 3);
      expect(world.row(third)).toMatchObject({ state: "failed" });
      expect(told(world, third)).toBe("Not checked");
      build(world, FALLBACK);
      expect(world.row(again(world, third, NOW + 3))["target"]).toBe("edge-fallback");
      build(world, { where: { subject: "app", match: { tag: "w*" } } });
      expect(again(world, run.row.id, NOW + 5)).toContain("no longer takes its event");
      expect(again(world, "nope", NOW + 5)).toContain("is gone");
    }));

  it("starts a build that a person asks for past debounce and throttle, and counts it for neither", () =>
    withWorld((world) => {
      build(world, {
        debounce: { period: 10_000 },
        throttle: { limit: 2, period: 60 * 60_000 },
      });
      world.publish(tagged("t-1"), NOW);
      const first = claim(world, MAC, NOW + 10_000)!;
      end(world, first, exited(1), NOW + 10_000);
      const second = again(world, first.row.id, NOW + 11_000);
      expect(world.row(second)["next_at"]).toBe(NOW + 11_000);
      // The next event waits its time, and it neither drops that run nor finds the limit spent.
      expect(world.publish(tagged("t-2"), NOW + 12_000)).toMatchObject({ deliveries: 1 });
      expect(world.row(second)["state"]).toBe("pending");
      expect(world.publish(tagged("t-3"), NOW + 13_000)).toMatchObject({ deliveries: 0 });
    }));

  it("moves the time for the fallback while an older run has its room, and only then", () =>
    withWorld((world) => {
      build(world, { ...FALLBACK, startTimeout: 1000, concurrency: { mode: "queue" }, runOn: "mac" });
      world.publish(tagged("t-1"), NOW);
      const first = claim(world, MAC)!;
      world.publish(tagged("t-2"), NOW);
      const second = () => world.rows()[1]!;
      tick(world, NOW + 1000);
      // Each look costs a write, so a short time does not mean one each second.
      expect(second()).toMatchObject({ target: "machine", state: "pending", start_by: NOW + 61_000 });
      end(world, first, exited(0), NOW + 2000);
      const next = claim(world, MAC, NOW + 2000)!;
      expect(next.row.id).toBe(second()["id"]);
      world.publish(tagged("t-3"), NOW + 3000);
      end(world, next, exited(0), NOW + 3000);
      tick(world, NOW + 4000);
      expect(world.rows()[2]).toMatchObject({ target: "edge-fallback", state: "pending" });
    }));

  it("ends a run whose card belongs to another repository now, before a machine or GitHub gets it", () =>
    withWorld((world) => {
      build(world, FALLBACK);
      world.publish(tagged("t-1"));
      const running = claim(world, MAC)!;
      world.publish(tagged("t-2"));
      const relink = (repo: string, repoId: string) =>
        store.putCard(
          world.sql,
          fixture("app", { roomId: "team", capabilities: { repo: { repo, repoId } } }),
        );
      relink("ann/other", "43");
      const error = "app belongs to another repository now, and this event is from ann/site.";
      expect(claim(world, MAC)).toBeNull();
      expect(world.engine.heartbeat(loadGraph(world.sql), MAC, leaseOf(running), NOW)).toBe("canceled");
      expect(world.rows()).toMatchObject([
        { state: "dead", error },
        { state: "dead", error },
      ]);
      world.engine.stopped(MAC, leaseOf(running), NOW);
      expect(again(world, running.row.id, NOW)).toBe(error);
    }));

  it("keeps with catchUp only the newest commit, and the older one says so", () =>
    withWorld((world) => {
      build(world, { catchUp: true });
      world.online.clear();
      world.publish(tagged("t-1"), NOW);
      world.publish(tagged("t-2"), NOW + 1);
      const [first, second] = world.rows();
      expect([first?.["state"], second?.["state"]]).toEqual(["dropped", "pending"]);
      expect(told(world, first!.id)).toBe("Cancelled");
      expect(told(world, second!.id)).toBe("Waits for a machine");
    }));

  it("starts nothing for the pull request of a stranger, on a machine, on GitHub or in kitshn", () =>
    withWorld((world) => {
      const on = "github.pr_synced";
      build(world, { on, ...FALLBACK }, "command");
      const handler = { kind: "op", op: "files.delete", input: { cardId: "app", path: null } };
      world.subscribe({ on, runOn: undefined, handler }, "op");
      expect(world.publish(pull(false, true, "p-1"))).toEqual({ deliveries: 0, skipped: 2 });
      expect(world.publish(pull(true, true, "p-2"))).toEqual({ deliveries: 1, skipped: 1 });
      expect(only(world)["subscription_id"]).toBe("op");
      expect(world.publish(pull(true, false, "p-3"))).toEqual({ deliveries: 2, skipped: 0 });
    }));

  it("needs the control that starts a workflow, and writes a check only with the control for that", () =>
    withWorld((world) => {
      const spec = { on: "github.tagged", where: { subject: "app" }, runOn: "mac" };
      const lacks = (more: object) =>
        subscriberProblem(
          loadGraph(world.sql),
          ANA,
          { ...spec, handler: { kind: "command", run: "make" }, ...more } as SubscriptionSpec,
          NOW,
          NOT_APPROVED,
        );
      const wire = store.getWire(world.sql, "w-ana")!;
      const ops = ["event:github.tagged", "github.mint_token", "events.run"];
      store.putWire(world.sql, { ...wire, ops });
      expect(lacks({})).toBeNull();
      expect(lacks(FALLBACK)).toContain("github.dispatch");
      store.putWire(world.sql, { ...wire, ops: [...ops, "github.dispatch"] });
      expect(lacks(FALLBACK)).toBeNull();
      const silent = (id: string) =>
        JSON.parse(
          world.sql.exec<{ record: string }>("SELECT record FROM commit_checks WHERE run = ?", id).one()
            .record,
        ).silent;
      build(world);
      world.publish(tagged("t-1"), NOW);
      store.putWire(world.sql, { ...wire, ops: [...ops, "github.set_check_run"] });
      world.publish(tagged("t-2"), NOW + 1);
      expect(world.rows().map(({ id }) => silent(id))).toEqual([true, undefined]);
    }));
});

/** erin, with `control` for these ops on the Room. */
const withReader = (ops: readonly string[]) => (world: World) => {
  store.putMember(world.sql, {
    id: "erin",
    kind: "leaf",
    verifier: "person",
    externalId: "erin@example.com",
    body: {},
  });
  store.putWire(world.sql, {
    id: "w-erin",
    targetKind: "room",
    targetId: "team",
    who: "erin",
    level: "control",
    ops: [...ops],
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
};

describe("events that name a key (K-2119)", () => {
  /** erin may run handlers on mac and get `value.expiring` of app, and reads API_TOKEN there until a test takes it. */
  const READS = ["event:value.expiring", "events.run", "secrets.read.API_TOKEN"];
  const expiring = {
    type: "value.expiring" as EventType,
    data: { cardId: "app", key: "API_TOKEN", expiresAt: NOW + 86_400_000, daysLeft: 1 },
  };

  it("ends a delivery at its claim and at its heartbeat once the subscriber may no longer name the key", () =>
    withWorld((world) => {
      withReader(READS)(world);
      world.subscribe({ on: "value.expiring" }, "erin-sub", "erin" as MemberId);
      expect(world.publish(expiring).deliveries).toBe(1);
      world.publish(expiring);
      const leased = claim(world, MAC)!;
      expect(leased.sub.id).toBe("erin-sub");
      // erin loses the read of API_TOKEN: the lease ends at its next heartbeat, and the pending row at its claim.
      withReader(["event:value.expiring", "events.run"])(world);
      expect(world.engine.heartbeat(loadGraph(world.sql), MAC, leaseOf(leased), NOW + 1000)).toBe("canceled");
      expect(claim(world, MAC, NOW + 2000)).toBeNull();
      expect(world.rows().map((row) => [row["state"], row["error"]])).toEqual([
        ["dead", expect.stringContaining("nor read this key")],
        ["dead", expect.stringContaining("nor read this key")],
      ]);
    }));
});

describe("subscription versions and executions", () => {
  const scope = { repo: "app", source: "org/app" };
  const desired = (name: string, run: string) => ({
    on: "job.ended",
    where: { subject: "app" },
    handler: { kind: "command", run },
    runOn: "mac",
    recipe: { ...scope, name },
  });
  function operations(world: World) {
    const { sql, storage, engine, isOnline } = world;
    store.putWire(sql, { ...store.getWire(sql, "w-ana")!, id: "w-owner", targetId: KITSHN_ROOM_ID });
    return async (name: EventOpName, input: unknown) => {
      const { result } = await runEventOp(storage, subscriberCaller(ANA), name, input, NOW, {
        askKey: new Uint8Array(32),
        events: { engine, isOnline },
      });
      if (!result.ok) throw Error("unexpected refusal");
      return result.data;
    };
  }

  it("asks an owner whose Wire needs a passkey for it, instead of hiding what others subscribed to", () =>
    withWorld(async (world) => {
      operations(world);
      store.putWire(world.sql, { ...store.getWire(world.sql, "w-owner")!, needsPasskey: true });
      store.putWire(world.sql, { ...store.getWire(world.sql, "w-ana")!, needsPasskey: true });
      withReader(["event:job.ended", "events.run"])(world);
      world.subscribe({}, "erin-sub", "erin" as MemberId);
      const run = async (name: EventOpName, input: unknown, passkey: boolean, who: MemberId = ANA) => {
        const { result } = await runEventOp(
          world.storage,
          { ...subscriberCaller(who), passkey },
          name,
          input,
          NOW,
          { askKey: new Uint8Array(32), events: { engine: world.engine, isOnline: world.isOnline } },
        );
        if (!result.ok) throw Error("unexpected refusal");
        return result.data;
      };
      expect(await run("subscriptions.list", {}, false)).toEqual({ subscriptions: [], locked: ["app"] });
      const shown = await run("subscriptions.list", {}, true);
      expect(shown).toMatchObject({ subscriptions: [{ id: "erin-sub" }] });
      expect(shown).not.toHaveProperty("locked");

      store.putMember(world.sql, {
        id: "stranger",
        kind: "leaf",
        verifier: "person",
        externalId: "stranger@example.com",
        body: {},
      });
      const input = { subscriptionId: "erin-sub" };
      await expect(run("subscriptions.delete", input, false)).rejects.toMatchObject({ code: "passkey" });
      await expect(run("subscriptions.delete", input, false, "stranger" as MemberId)).rejects.toMatchObject({
        code: "not-found",
      });
      // Only the subscriber may update or replay, so a passkey would not help ana there.
      const deliveryId = (world.publish({}), world.rows()[0]!["id"] as string);
      await expect(run("deliveries.replay", { deliveryId }, false)).rejects.toMatchObject({
        code: "not-found",
      });
      await expect(
        run("subscriptions.update", { ...input, spec: world.engine.subscription("erin-sub")!.spec }, false),
      ).rejects.toMatchObject({ code: "not-found" });
      await expect(run("deliveries.cancel", { deliveryId }, false)).rejects.toMatchObject({
        code: "passkey",
      });
      expect(world.engine.subscription("erin-sub")).not.toBeNull();
      await run("subscriptions.delete", input, true);
      expect(world.engine.subscription("erin-sub")).toBeNull();
    }));

  it("skips a subscription that this version cannot read, and keeps it with its waiting delivery", () =>
    withWorld(({ storage, sql, subscribe, publish, rows, isOnline }) => {
      subscribe({}, "newer");
      publish({});
      sql.exec(
        "UPDATE event_subscriptions SET spec = json_set(spec, '$.on', 'site.imagined') WHERE id = 'newer'",
      );
      const other = subscribe({}, "other");
      const logs = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => logs.mockRestore());
      const engine = new EventEngine(storage);
      expect(engine.allSubscriptions().map(({ id }) => id)).toEqual([other]);
      expect(engine.subscribed("job.ended")).toBe(true);
      expect(logs.mock.calls).toEqual([[expect.stringContaining("newer")]]);
      publish({});
      expect(engine.claim(loadGraph(sql), MAC, NOW, isOnline)?.sub.id).toBe(other);
      expect(engine.tick(NOW, () => loadGraph(sql))).toMatchObject({ orphaned: 0 });
      expect(rows().find((row) => row.subscription_id === "newer")).toMatchObject({ state: "pending" });
      expect(sql.exec("SELECT id FROM event_subscriptions ORDER BY id").toArray()).toEqual([
        { id: "newer" },
        { id: "other" },
      ]);
    }));

  it("offers bound code only to a daemon that understands revisions", () =>
    withWorld(async (world) => {
      const call = operations(world);
      store.putCard(
        world.sql,
        fixture("repo", { roomId: "team", capabilities: { repo: { repo: "org/app", repoId: "1" } } }),
      );
      const handler = { kind: "recipe", repo: "repo", export: "test" };
      const unbound = { ...desired("test", "one"), handler };
      await expect(call("subscriptions.create", unbound)).rejects.toThrow("revision");
      const revision = "a".repeat(40);
      await call("subscriptions.create", { ...unbound, handler: { ...handler, revision } });
      world.publish({});
      expect(world.engine.claim(loadGraph(world.sql), MAC, NOW, world.isOnline, false)).toBeNull();
      const first = claim(world, MAC)!;
      expect(first.target).toEqual({ kind: "machine", handler: { ...handler, revision } });
      expect(first.execution).toMatchObject({ revision, authority: ANA, owner: MAC, attempt: 1 });
      expect(world.engine.complete(MAC, leaseOf(first), { _tag: "retry", delay: 1000 }, NOW)).toBe("ok");
      expect(claim(world, MAC, NOW + 1000)?.target).toEqual(first.target);
    }));

  it("fails over recipe deliveries past an online runtime-less machine, waits for offline peers, and dead-letters when no machine can run them", () =>
    withWorld(async (world) => {
      const call = operations(world);
      store.putCard(
        world.sql,
        fixture("repo", { roomId: "team", capabilities: { repo: { repo: "org/app", repoId: "1" } } }),
      );
      const handler = { kind: "recipe", repo: "repo", export: "test", revision: "a".repeat(40) };
      const { subscriptionId } = (await call("subscriptions.create", {
        ...desired("test", "failover"),
        runOn: [MAC, PI],
        handler,
      })) as { subscriptionId: string };
      // Both MAC and PI are online, MAC lacks a recipe runtime while PI has one: MAC skips and PI takes it.
      const piOnlyRecipes = (place: CardId) => world.isOnline(place) && place !== MAC;
      world.publish({ id: "e-failover" });
      expect(
        world.engine.claim(loadGraph(world.sql), MAC, NOW, world.isOnline, "missing", piOnlyRecipes),
      ).toBeNull();
      const leased = world.engine.claim(loadGraph(world.sql), PI, NOW, world.isOnline, true, piOnlyRecipes);
      expect(leased?.row.event_id).toBe("e-failover");
      expect(world.engine.complete(PI, leaseOf(leased!), { _tag: "ack" }, NOW)).toBe("ok");

      // A command subscription still gives priority to MAC even though MAC lacks a recipe runtime.
      world.subscribe({ runOn: [MAC, PI], handler: { kind: "command", run: "echo hi" } }, "s-cmd");
      world.publish({ id: "e-cmd" });
      // PI claims the recipe delivery for e-cmd (failing over past MAC) and must not claim s-cmd.
      const cmdRecipe = world.engine.claim(
        loadGraph(world.sql),
        PI,
        NOW,
        world.isOnline,
        true,
        piOnlyRecipes,
      );
      expect(cmdRecipe?.sub.id).toBe(subscriptionId);
      expect(world.engine.complete(PI, leaseOf(cmdRecipe!), { _tag: "ack" }, NOW)).toBe("ok");
      expect(
        world.engine.claim(loadGraph(world.sql), PI, NOW, world.isOnline, true, piOnlyRecipes),
      ).toBeNull();
      const cmdLeased = world.engine.claim(
        loadGraph(world.sql),
        MAC,
        NOW,
        world.isOnline,
        "missing",
        piOnlyRecipes,
      );
      expect(cmdLeased?.sub.id).toBe("s-cmd");
      expect(world.engine.complete(MAC, leaseOf(cmdLeased!), { _tag: "ack" }, NOW)).toBe("ok");
      world.engine.deleteSubscription("s-cmd", NOW);

      // When PI is offline, MAC skips claiming and leaves the recipe delivery pending for PI.
      world.online.delete(PI);
      world.publish({ id: "e-wait" });
      expect(
        world.engine.claim(loadGraph(world.sql), MAC, NOW, world.isOnline, "missing", piOnlyRecipes),
      ).toBeNull();
      const waiting = world.engine.deliveries([subscriptionId], { state: "pending", limit: 10 });
      expect(waiting.map((each) => each.event.id)).toEqual(["e-wait"]);

      // When PI comes back online and ALSO lacks a recipe runtime, no machine in runOn can run it: end dead.
      world.online.add(PI);
      const neither = () => false;
      expect(
        world.engine.claim(loadGraph(world.sql), PI, NOW, world.isOnline, "missing", neither),
      ).toBeNull();
      const dead = world.engine.deliveries([subscriptionId], { state: "dead", limit: 10 });
      expect(dead).toHaveLength(1);
      expect(dead[0]).toMatchObject({ event: { id: "e-wait" }, error: NO_RECIPE_RUNTIME });

      // Single-machine runOn with no runtime ends dead with NO_RECIPE_RUNTIME instead of stranding pending.
      const { subscriptionId: soloId } = (await call("subscriptions.create", {
        ...desired("test", "solo"),
        runOn: MAC,
        handler,
      })) as { subscriptionId: string };
      world.publish({ id: "e-solo" });
      expect(
        world.engine.claim(loadGraph(world.sql), MAC, NOW, world.isOnline, "missing", piOnlyRecipes),
      ).toBeNull();
      const soloDead = world.engine.deliveries([soloId], { state: "dead", limit: 10 });
      expect(soloDead).toHaveLength(1);
      expect(soloDead[0]).toMatchObject({ event: { id: "e-solo" }, error: NO_RECIPE_RUNTIME });
    }));

  it("binds a child to the parent attempt at publish, even after a replay", () =>
    withWorld((world) => {
      world.subscribe({});
      store.putJob(world.sql, {
        id: "root",
        caller: ANA,
        kind: "action",
        placeId: MAC,
        cardId: "app",
        state: "succeeded",
        summary: null,
        progress: { commandId: "intent" },
        createdAt: NOW,
      });
      world.publish({ id: "root" });
      const first = claim(world, MAC)!;
      expect(first.execution).toMatchObject({ commandId: "intent", parentExecutionId: "root" });
      world.publish({ causationId: first.row.id, depth: 1 });
      world.engine.complete(MAC, leaseOf(first), { _tag: "term", reason: "done" }, NOW);
      expect(world.engine.replay(first.row.id, NOW + 1)).toBe(true);
      const child = claim(world, MAC, NOW + 1)!;
      expect(claim(world, MAC, NOW + 1)?.execution.attempt).toBe(2);
      expect(world.engine.delivery(child.row.id)?.view.executions[0]).toMatchObject({
        parentExecutionId: first.execution.id,
        commandId: "intent",
        origin: "event",
        target: "machine",
      });
    }));

  it("validates the complete set and fences a stale writer, even in the same millisecond", () =>
    withWorld(async (world) => {
      const call = operations(world);
      const add = { ...scope, expected: [], keep: [], specs: [desired("build", "one")] };
      expect(await call("subscriptions.replace", add)).toEqual({ changed: 1 });
      const [sub] = world.engine.allSubscriptions();
      const update = { ...add, expected: [{ id: sub!.id, version: 1 }], specs: [desired("build", "two")] };
      const invalid = { ...desired("test", "test"), runOn: "missing" };
      await expect(
        call("subscriptions.replace", { ...update, specs: [...update.specs, invalid] }),
      ).rejects.toThrow();
      await expect(
        call("subscriptions.replace", { ...update, specs: [...update.specs, ...update.specs] }),
      ).rejects.toThrow("unique name");
      expect(world.engine.allSubscriptions()).toEqual([sub]);
      expect(store.recentChanges(world.sql, 10)).toHaveLength(1);
      expect(await call("subscriptions.replace", update)).toEqual({ changed: 1 });
      expect(await call("subscriptions.replace", update)).toEqual({ changed: 0 });
      await expect(call("subscriptions.replace", { ...update, specs: [] })).rejects.toThrow("changed");
      expect(world.engine.subscription(sub!.id)).toMatchObject({
        version: 2,
        spec: { handler: { run: "two" } },
      });
      expect(store.recentChanges(world.sql, 10)).toHaveLength(2);
    }));

  it("rolls back the set and the cache when the History commit refuses", () =>
    withWorld(async (world) => {
      const call = operations(world);
      const before = world.subscribe(desired("old", "one"));
      world.publish({});
      store.deleteWire(world.sql, "w-owner");
      await expect(
        call("subscriptions.replace", {
          ...scope,
          keep: [],
          expected: [{ id: before, version: 1 }],
          specs: [desired("new", "two")],
        }),
      ).rejects.toThrow("K-105");
      expect(world.engine.allSubscriptions().map((sub) => sub.id)).toEqual([before]);
      expect(claim(world, MAC)?.target).toEqual({
        kind: "machine",
        handler: { kind: "command", run: "one" },
      });
      expect(store.recentChanges(world.sql, 1)).toEqual([]);
    }));

  it("preserves terminal history and fences old pending, leased, credential and replay paths", () =>
    withWorld(async (world) => {
      const call = operations(world);
      const id = world.subscribe(desired("build", "one"));
      world.publish({});
      const done = claim(world, MAC)!;
      expect(world.engine.complete(MAC, leaseOf(done), { _tag: "ack" }, NOW)).toBe("ok");
      world.publish({});
      const active = claim(world, MAC)!;
      world.publish({});
      await call("subscriptions.replace", {
        ...scope,
        keep: [],
        expected: [{ id, version: 1 }],
        specs: [desired("build", "two")],
      });
      const restart = new EventEngine(world.storage);
      expect(restart.held(MAC, leaseOf(active), NOW)).toBeNull();
      expect(restart.heartbeat(loadGraph(world.sql), MAC, leaseOf(active), NOW)).toBe("canceled");
      expect(restart.complete(MAC, leaseOf(active), { _tag: "ack" }, NOW)).toBe("fenced");
      expect(restart.stopped(MAC, leaseOf(active), NOW)).toBe("fenced");
      expect(restart.delivery(active.row.id)?.view).toMatchObject({
        state: "canceled",
        executions: [{ ...active.execution, state: "succeeded", endedAt: NOW }],
      });
      expect(world.engine.replay(active.row.id, NOW)).toBe(false);
      expect(restart.delivery(done.row.id)?.view).toMatchObject({
        state: "succeeded",
        subscriptionVersion: 1,
      });
      world.publish({});
      // The one that waited, and then the new one.
      for (let each = 0; each < 2; each++)
        expect(claim(world, MAC)).toMatchObject({
          target: { handler: { run: "two" } },
          row: { subscription_version: 2 },
        });
      await call("subscriptions.replace", { ...scope, keep: [], expected: [{ id, version: 2 }], specs: [] });
      expect(world.engine.allSubscriptions()).toEqual([]);
      const listed = await call("deliveries.list", { subscriptionId: id });
      expect(listed).toMatchObject({
        deliveries: expect.arrayContaining([
          expect.objectContaining({ id: done.row.id, state: "succeeded" }),
        ]),
      });
      expect(world.rows()).toHaveLength(4);
      // Its machine never confirmed the stop, so the attempt ends with its lease.
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      const later = NOW + LEASE_MS + DELIVERIES_KEPT_MS + 1;
      expect(world.engine.tick(later, () => loadGraph(world.sql)).pruned).toBe(4);
      expect(world.engine.retiredIds(ANA)).toEqual([]);
    }));

  it("fences even before the alarm sweeps and acknowledges a duplicate without a second write or push", () =>
    withWorld((world) => {
      world.subscribe({ notify: "always" });
      world.publish({});
      const first = claim(world, MAC)!;
      expect(world.engine.complete(MAC, leaseOf(first), { _tag: "ack" }, NOW + LEASE_MS)).toBe("fenced");
      expect(world.engine.heartbeat(loadGraph(world.sql), MAC, leaseOf(first), NOW + LEASE_MS)).toBe(
        "fenced",
      );
      world.engine.tick(NOW + LEASE_MS, () => loadGraph(world.sql));
      const next = claim(world, MAC, NOW + LEASE_MS)!;
      const end = () => world.engine.complete(MAC, leaseOf(next), { _tag: "ack" }, NOW + LEASE_MS + 1);
      expect(end()).toBe("ok");
      const before = world.engine.rowsToday(NOW);
      expect(end()).toBe("ok");
      expect(world.engine.rowsToday(NOW)).toBe(before);
      expect(world.engine.takeEnded()).toHaveLength(1);
      expect(world.engine.delivery(next.row.id)?.view.executions).toEqual([
        { ...first.execution, state: "lost", endedAt: NOW + LEASE_MS },
        { ...next.execution, state: "succeeded", endedAt: NOW + LEASE_MS + 1 },
      ]);
    }));
});
