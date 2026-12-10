import type { OfflineTrigger } from "@kitshn/core";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalEvents } from "./events.ts";
import { machineOps } from "./machine-ops.ts";
import { OUTBOX_FILE, Outbox, type LocalEvent } from "./outbox.ts";
import { C, tempFolder } from "./testkit.ts";
import { TRIGGERS_FILE, Triggers } from "./triggers.ts";

const placeId = C("mac");

const wake = (id: string, sleptMs = 120_000): LocalEvent => ({
  id,
  type: "place.wake",
  subject: placeId,
  seq: 1,
  time: Date.now(),
  data: { placeId, sleptMs },
});

const trigger = (subscriptionId: string, extra: Partial<OfflineTrigger> = {}): OfflineTrigger => ({
  subscriptionId,
  on: "place.wake",
  subjects: [placeId],
  run: "true",
  maxAttempts: 2,
  ...extra,
});

/** A kitshn that answers the machine ops from `answer` and records each call in order. */
function fakeKitshn(answer: (op: string, input: unknown) => unknown | Promise<unknown>) {
  const calls: { op: string; input: unknown }[] = [];
  const fetcher = (async (url: URL | string, init?: RequestInit) => {
    const op = new URL(String(url)).pathname.slice("/op/".length);
    const input: unknown = JSON.parse(String(init?.body));
    calls.push({ op, input });
    return Response.json({ ok: true, data: await answer(op, input) });
  }) as typeof fetch;
  return {
    calls,
    ops: machineOps({ server: "https://kit.example", clientId: "c", clientSecret: "s" }, fetcher),
  };
}

function setup(answer: (op: string, input: unknown) => unknown, triggers: readonly OfflineTrigger[] = []) {
  const data = tempFolder();
  const logs: string[] = [];
  const log = (text: string) => logs.push(text);
  const table = new Triggers(data, log);
  table.replace(triggers);
  const outbox = new Outbox(data, log);
  const kitshn = fakeKitshn(answer);
  const ran: string[] = [];
  const events = new LocalEvents({
    placeId,
    outbox,
    triggers: table,
    ops: kitshn.ops,
    log,
    graceMs: 5,
    retryMs: () => 1,
    runTrigger: async (each, event, attempt) => {
      ran.push(`${each.subscriptionId}:${event.id}:${attempt}`);
      return each.run === "true" ? 0 : 1;
    },
  });
  return { data, logs, outbox, kitshn, ran, events };
}

const settle = async (events: LocalEvents, ms = 30) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  await events.idle();
};

describe("triggers.json", () => {
  it("is written 0600 through a rename, read again at the start, and loses a trigger that kitshn drops", () => {
    const data = tempFolder();
    const table = new Triggers(data, () => {});
    table.replace([trigger("s1"), trigger("s2")]);
    const file = join(data, TRIGGERS_FILE);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new Triggers(data, () => {}).list.map((each) => each.subscriptionId)).toEqual(["s1", "s2"]);
    table.replace([trigger("s2")]);
    expect(new Triggers(data, () => {}).list.map((each) => each.subscriptionId)).toEqual(["s2"]);
    expect(readFileSync(file, "utf8")).not.toContain("s1");
  });

  it("starts with no trigger from a broken file, with one log line", () => {
    const data = tempFolder();
    writeFileSync(join(data, TRIGGERS_FILE), JSON.stringify([{ subscriptionId: "s1", on: "nope" }]));
    const logs: string[] = [];
    expect(new Triggers(data, (text) => logs.push(text)).list).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("takes an event only for its type, one of its subjects and every match field", () => {
    const data = tempFolder();
    const table = new Triggers(data, () => {});
    table.replace([
      trigger("any"),
      trigger("long", { match: { sleptMs: 120_000 } }),
      trigger("short", { match: { sleptMs: 5 } }),
      trigger("other", { subjects: [C("pc")] }),
      trigger("login", { on: "place.login" }),
    ]);
    expect(table.taking(wake("wake-1")).map((each) => each.subscriptionId)).toEqual(["any", "long"]);
  });
});

describe("local events", () => {
  it("never calls kitshn for a type that no subscription takes", async () => {
    const { events, kitshn } = setup(() => ({ results: [] }));
    events.online(["place.boot"]);
    events.emit(wake("wake-1"));
    await settle(events);
    expect(kitshn.calls).toEqual([]);
  });

  it("publishes a subscribed type at once while online, and runs no offline trigger", async () => {
    const { events, kitshn, ran } = setup(
      () => ({ id: "wake-1", deliveries: 1, skipped: 0 }),
      [trigger("s1")],
    );
    events.online(["place.wake"]);
    events.emit(wake("wake-1"));
    await settle(events);
    expect(kitshn.calls.map((call) => call.op)).toEqual(["events.publish"]);
    expect(ran).toEqual([]);
  });

  it("runs the offline triggers while kitshn is unreachable, then reports the runs before it publishes", async () => {
    const { events, kitshn, ran, data } = setup(
      (op, input) =>
        op === "deliveries.report"
          ? { results: (input as { runs: unknown[] }).runs.map(() => "recorded") }
          : { id: "wake-1", deliveries: 0, skipped: 1 },
      [trigger("s1"), trigger("s2", { run: "false" })],
    );
    events.emit(wake("wake-1"));
    await settle(events);
    expect(ran).toEqual(["s1:wake-1:1", "s2:wake-1:1", "s2:wake-1:2"]);
    expect(kitshn.calls).toEqual([]);
    const file = join(data, OUTBOX_FILE);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    events.online(["place.wake"]);
    await settle(events);
    expect(kitshn.calls.map((call) => call.op)).toEqual(["deliveries.report", "events.publish"]);
    const runs = (
      kitshn.calls[0]!.input as {
        runs: { subscriptionId: string; ok: boolean; attempts: number; error?: string }[];
      }
    ).runs;
    expect(
      runs.map(({ subscriptionId, ok, attempts, error }) => ({ subscriptionId, ok, attempts, error })),
    ).toEqual([
      { subscriptionId: "s1", ok: true, attempts: 1, error: undefined },
      { subscriptionId: "s2", ok: false, attempts: 2, error: "exit 1" },
    ]);
    expect(existsSync(file)).toBe(false);
  });

  it("keeps the outbox and publishes nothing when the report does not reach kitshn", async () => {
    // While unreachable, the fake fetch rejects, as a transport failure does.
    let reachable = false;
    const { events, kitshn, outbox } = setup(
      (op, input) => {
        if (!reachable) throw new Error("offline");
        return op === "deliveries.report"
          ? { results: (input as { runs: unknown[] }).runs.map(() => "duplicate") }
          : { id: "wake-1", deliveries: 0, skipped: 1 };
      },
      [trigger("s1")],
    );
    events.emit(wake("wake-1"));
    await settle(events);
    events.online(["place.wake"]);
    await settle(events);
    expect(kitshn.calls.map((call) => call.op)).toEqual(["deliveries.report"]);
    expect(outbox.read()).toHaveLength(1);

    reachable = true;
    events.offline();
    events.online(["place.wake"]);
    await settle(events);
    expect(kitshn.calls.map((call) => call.op)).toEqual([
      "deliveries.report",
      "deliveries.report",
      "events.publish",
    ]);
    expect(outbox.read()).toEqual([]);
  });

  it("drops each run that kitshn answered, refused ones too, and an unsubscribed kept event with no call", async () => {
    const { events, kitshn, outbox } = setup(
      (op, input) => ({ results: (input as { runs: unknown[] }).runs.map(() => "refused") }),
      [trigger("gone")],
    );
    events.emit(wake("wake-1"));
    await settle(events);
    events.online(["place.boot"]);
    await settle(events);
    expect(kitshn.calls.map((call) => call.op)).toEqual(["deliveries.report"]);
    expect(outbox.read()).toEqual([]);
  });
});
