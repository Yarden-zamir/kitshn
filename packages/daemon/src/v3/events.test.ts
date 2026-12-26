import type { OfflineTrigger } from "@kitshn/core";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalEvents } from "./events.ts";
import { machineOps } from "./machine-ops.ts";
import { refusedUpgrade } from "./connect.ts";
import { MAX_OUTBOX_AGE_MS, MAX_OUTBOX_ENTRIES, OUTBOX_FILE, Outbox, type LocalEvent } from "./outbox.ts";
import { C, tempFolder, until } from "./testkit.ts";
import { TRIGGERS_FILE, Triggers } from "./triggers.ts";

const placeId = C("mac");
const SERVER = "https://kit.example";
const table = (data: string, log: (text: string) => void = () => {}, now?: () => number) =>
  new Triggers({ data, server: SERVER, placeId, log, ...(now === undefined ? {} : { now }) });
/** An answer of kitshn that refuses the call. */
const refusal = (status: number, code: string, message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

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
  timeoutMs: 60_000,
  until: null,
  ...extra,
});

/** A kitshn that answers the machine ops from `answer` and records each call in order. */
function fakeKitshn(answer: (op: string, input: unknown) => unknown) {
  const calls: { op: string; input: unknown }[] = [];
  const fetcher = (async (url: URL | string, init?: RequestInit) => {
    const op = new URL(String(url)).pathname.slice("/op/".length);
    const input: unknown = await new Response(init?.body).json();
    calls.push({ op, input });
    const data = await answer(op, input);
    return data instanceof Response ? data : Response.json({ ok: true, data });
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
  const offline = table(data, log);
  offline.replace(triggers);
  const outbox = new Outbox(data, log);
  const kitshn = fakeKitshn(answer);
  const ran: string[] = [];
  const events = new LocalEvents({
    placeId,
    outbox,
    triggers: offline,
    ops: kitshn.ops,
    log,
    graceMs: 5,
    retryMs: () => 1,
    runTrigger: async (each, event, attempt) => {
      ran.push(`${each.subscriptionId}:${event.id}:${attempt}`);
      return each.run === "true" ? 0 : 1;
    },
  });
  return { data, logs, outbox, kitshn, ran, events, offline };
}

const settle = async (events: LocalEvents, ms = 30) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  await events.idle();
};

it.skipIf(process.platform === "win32")("gives an offline command the PATH of a command", async () => {
  const data = tempFolder();
  const out = join(data, "path");
  const offline = table(data);
  offline.replace([trigger("s1", { run: `echo "$PATH" > "${out}"` })]);
  const events = new LocalEvents({
    placeId,
    outbox: new Outbox(data, () => {}),
    triggers: offline,
    ops: fakeKitshn(() => null).ops,
    log: () => {},
    graceMs: 5,
    env: () => ({ PATH: "/usr/bin:/bin:/of/the/person" }),
  });
  // kitshn never came, so its offline trigger runs.
  events.emit(wake("wake-1"));
  await until(() => existsSync(out) && readFileSync(out, "utf8") !== "", "the command");
  expect(readFileSync(out, "utf8")).toBe("/usr/bin:/bin:/of/the/person\n");
  await events.idle();
});

describe("triggers.json", () => {
  it("is written 0600 through a rename, read again at the start, and loses a trigger that kitshn drops", () => {
    const data = tempFolder();
    const triggers = table(data);
    triggers.replace([trigger("s1"), trigger("s2")]);
    const file = join(data, TRIGGERS_FILE);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(table(data).list.map((each) => each.subscriptionId)).toEqual(["s1", "s2"]);
    triggers.replace([trigger("s2")]);
    expect(table(data).list.map((each) => each.subscriptionId)).toEqual(["s2"]);
    expect(readFileSync(file, "utf8")).not.toContain("s1");
  });

  it("starts with no trigger from a broken file, with one log line", () => {
    const data = tempFolder();
    writeFileSync(join(data, TRIGGERS_FILE), JSON.stringify([{ subscriptionId: "s1", on: "nope" }]));
    const logs: string[] = [];
    expect(table(data, (text) => logs.push(text)).list).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("takes an event only for its type, one of its subjects and every match field", () => {
    const data = tempFolder();
    const triggers = table(data);
    triggers.replace([
      trigger("any"),
      trigger("long", { match: { sleptMs: 120_000 } }),
      trigger("short", { match: { sleptMs: 5 } }),
      trigger("other", { subjects: [C("pc")] }),
      trigger("login", { on: "place.login" }),
    ]);
    expect(triggers.taking(wake("wake-1")).map((each) => each.subscriptionId)).toEqual(["any", "long"]);
  });

  it("never runs a trigger past its until, and drops it from the file", () => {
    const data = tempFolder();
    let now = 1000;
    const triggers = table(
      data,
      () => {},
      () => now,
    );
    triggers.replace([trigger("ends", { until: 2000 }), trigger("stays")]);
    expect(triggers.taking(wake("wake-1")).map((each) => each.subscriptionId)).toEqual(["ends", "stays"]);
    now = 2000;
    expect(triggers.taking(wake("wake-2")).map((each) => each.subscriptionId)).toEqual(["stays"]);
    expect(readFileSync(join(data, TRIGGERS_FILE), "utf8")).not.toContain("ends");
  });

  it("drops a file of another kitshn or another place, and every trigger when kitshn refuses the machine", () => {
    const data = tempFolder();
    table(data).replace([trigger("s1")]);
    const file = join(data, TRIGGERS_FILE);
    const other = new Triggers({ data, server: "https://other.example/x", placeId, log: () => {} });
    expect(other.list).toEqual([]);
    expect(existsSync(file)).toBe(false);

    table(data).replace([trigger("s1")]);
    expect(new Triggers({ data, server: SERVER, placeId: C("pc"), log: () => {} }).list).toEqual([]);
    expect(existsSync(file)).toBe(false);

    const kept = table(data);
    kept.replace([trigger("s1")]);
    kept.clear();
    expect(kept.taking(wake("wake-1"))).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("clears on a 401, 403 or 404 of /connect, never on an outage or a known machine", async () => {
    const identity = { server: SERVER, clientId: "c", clientSecret: "s" };
    const answering = (status: number) =>
      (async () => new Response("x", { status })) as unknown as typeof fetch;
    for (const status of [401, 403, 404])
      expect(await refusedUpgrade(identity, answering(status))).toBe(status);
    for (const status of [426, 500, 502, 302])
      expect(await refusedUpgrade(identity, answering(status))).toBeNull();
    const unreachable = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await refusedUpgrade(identity, unreachable)).toBeNull();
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

  it("works beside a type that this machine does not know, online and offline, also after a restart", async () => {
    const strange = trigger("strange", { on: "place.moon_landing" });
    const { events, kitshn, ran, data } = setup(
      () => ({ id: "wake-1", deliveries: 1, skipped: 0 }),
      [strange, trigger("s1")],
    );
    expect(table(data).list.map((each) => each.subscriptionId)).toEqual(["strange", "s1"]);
    events.online(["accounts.logged_out", "place.moon_landing", "place.wake"]);
    events.emit(wake("wake-1"));
    await settle(events);
    expect(kitshn.calls.map((call) => call.op)).toEqual(["events.publish"]);
    events.offline();
    events.emit(wake("wake-2"));
    await settle(events);
    expect(ran).toEqual(["s1:wake-2:1"]);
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

  it("records a try that passed its timeout as failed, and kills it", async () => {
    const outbox = new Outbox(tempFolder(), () => {});
    const killed: string[] = [];
    const slow = new LocalEvents({
      placeId,
      outbox,
      triggers: (() => {
        const triggers = table(tempFolder());
        triggers.replace([trigger("slow", { maxAttempts: 1, timeoutMs: 20 })]);
        return triggers;
      })(),
      ops: fakeKitshn(() => ({})).ops,
      log: () => {},
      graceMs: 5,
      runTrigger: (_trigger, event, _attempt, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            killed.push(event.id);
            resolve(null);
          }),
        ),
    });
    slow.emit(wake("wake-1"));
    await settle(slow, 80);
    expect(killed).toEqual(["wake-1"]);
    expect(outbox.read().map((entry) => [entry.run.ok, entry.run.error])).toEqual([
      [false, "timed out after 0.02 s"],
    ]);
  });

  it("drops only the run that kitshn refuses, keeps going, and keeps all on a budget refusal", async () => {
    let budgetSpent = true;
    const { events, kitshn, outbox, logs } = setup(
      (op, input) => {
        if (op !== "deliveries.report") return { id: "x", deliveries: 0, skipped: 0 };
        const runs = (input as { runs: { subscriptionId: string }[] }).runs;
        if (budgetSpent) return refusal(429, "budget", "Not today.");
        if (runs.some((run) => run.subscriptionId === "bad"))
          return refusal(400, "invalid", "a run of the report does not fit");
        return { results: runs.map(() => "recorded") };
      },
      [trigger("s1"), trigger("bad"), trigger("s3")],
    );
    events.emit(wake("wake-1"));
    await settle(events);
    events.online(["place.wake"]);
    await settle(events);
    expect(outbox.read()).toHaveLength(3);
    expect(kitshn.calls.map((call) => call.op)).toEqual(["deliveries.report"]);

    budgetSpent = false;
    events.offline();
    events.online(["place.wake"]);
    await settle(events);
    expect(outbox.read()).toEqual([]);
    expect(logs.some((line) => line.includes("dropped the offline run of bad"))).toBe(true);
    // The kept event goes out after the poison run is gone.
    expect(kitshn.calls.at(-1)!.op).toBe("events.publish");
  });

  it("keeps at most 500 runs of the last 7 days", () => {
    const data = tempFolder();
    const now = Date.now();
    const line = (index: number, ranAt: number) =>
      `${JSON.stringify({
        source: "place:mac",
        run: { subscriptionId: "s1", event: wake(`wake-${index}`), ok: true, attempts: 1, ranAt },
      })}\n`;
    const old = line(0, now - MAX_OUTBOX_AGE_MS - 1);
    const fresh = Array.from({ length: MAX_OUTBOX_ENTRIES + 1 }, (_, index) => line(index + 1, now)).join("");
    writeFileSync(join(data, OUTBOX_FILE), old + fresh);
    const outbox = new Outbox(data, () => {});
    outbox.cap(now);
    const ids = outbox.read().map((entry) => entry.run.event.id);
    expect(ids).toHaveLength(MAX_OUTBOX_ENTRIES);
    expect(ids[0]).toBe("wake-2");
  });
});
