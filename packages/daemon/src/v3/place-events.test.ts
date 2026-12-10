import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LocalEvent } from "./outbox.ts";
import {
  PLACE_EVENTS_FILE,
  type LoginProbe,
  PlaceWatch,
  WAKE_MIN_MS,
  osProbes,
  sleptMs,
} from "./place-events.ts";
import { C, fakeRunner, tempFolder } from "./testkit.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function watch(data: string, boot: string | null, login: () => LoginProbe) {
  const events: LocalEvent[] = [];
  const logs: string[] = [];
  const place = new PlaceWatch({
    data,
    placeId: C("mac"),
    probes: { bootKey: async () => boot, login: async () => login(), wall: () => 1000, mono: () => 0 },
    emit: (event) => events.push(event),
    log: (text) => logs.push(text),
    loginEveryMs: 3_600_000,
    tickMs: 3_600_000,
  });
  return { place, events, logs };
}

describe("place events", () => {
  it("fires boot and login once each, also across a restart of the daemon", async () => {
    const data = tempFolder();
    let session: LoginProbe = { kind: "none" };
    const first = watch(data, "boot-a", () => session);
    await first.place.start();
    session = { kind: "session", key: "1 Wed Dec 10 03:23:34 2026" };
    await first.place.checkLogin();
    await first.place.checkLogin();
    first.place.stop();
    expect(first.events.map((event) => event.type)).toEqual(["place.boot", "place.login"]);
    const [boot, login] = first.events as [LocalEvent, LocalEvent];
    expect(boot.data).toEqual({ placeId: "mac", bootId: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(login.data).toEqual(boot.data);
    expect([boot.id, login.id].every((id) => ID.test(id))).toBe(true);
    expect([boot.seq, login.seq]).toEqual([1, 2]);
    if (process.platform !== "win32")
      expect(statSync(join(data, PLACE_EVENTS_FILE)).mode & 0o777).toBe(0o600);

    // A restart (or a self-update) in the same boot and login session fires nothing.
    const again = watch(data, "boot-a", () => session);
    await again.place.start();
    again.place.stop();
    expect(again.events).toEqual([]);

    // A new boot and a new login fire again, with a seq that goes on.
    session = { kind: "session", key: "2 Thu Dec 11 08:00:00 2026" };
    const next = watch(data, "boot-b", () => session);
    await next.place.start();
    next.place.stop();
    expect(next.events.map((event) => [event.type, event.seq])).toEqual([
      ["place.boot", 3],
      ["place.login", 4],
    ]);
  });

  it("fires no login on an OS that shows none, and says so once", async () => {
    const { place, events, logs } = watch(tempFolder(), null, () => ({
      kind: "unknown",
      why: "no loginctl",
    }));
    await place.start();
    await place.checkLogin();
    place.stop();
    expect(events).toEqual([]);
    expect(logs.filter((line) => line.includes("place.login"))).toHaveLength(1);
  });

  it("reads a sleep from a wall clock past the monotonic one, or from a late tick", () => {
    const tick = 15_000;
    const start = { wall: 1_000_000, mono: 500 };
    // On time: no sleep.
    expect(sleptMs(start, { wall: start.wall + tick, mono: start.mono + tick }, tick)).toBeNull();
    // macOS and Linux: the monotonic clock stood still for 10 minutes.
    expect(sleptMs(start, { wall: start.wall + tick + 600_000, mono: start.mono + tick }, tick)).toBe(
      600_000,
    );
    // Windows: the monotonic clock ran on, but the tick came 10 minutes late.
    expect(
      sleptMs(start, { wall: start.wall + tick + 600_000, mono: start.mono + tick + 600_000 }, tick),
    ).toBe(600_000);
    // A short delay is no sleep.
    expect(
      sleptMs(start, { wall: start.wall + tick + WAKE_MIN_MS - 1, mono: start.mono + tick }, tick),
    ).toBeNull();
  });
});

describe("macOS boot id", () => {
  it("reads kern.bootsessionuuid, which an NTP step never moves, and kern.boottime only without it", async () => {
    const withUuid = fakeRunner((command) =>
      command.endsWith("kern.bootsessionuuid") ? { stdout: "86AB6FF8-1C7B\n" } : { stdout: "{ sec = 1 }" },
    );
    expect(await osProbes(withUuid.runner, "darwin").bootKey()).toBe("86AB6FF8-1C7B");
    expect(withUuid.commands()).toEqual(["sysctl -n kern.bootsessionuuid"]);

    const without = fakeRunner((command) =>
      command.endsWith("kern.bootsessionuuid") ? { code: 1 } : { stdout: "{ sec = 1 }" },
    );
    expect(await osProbes(without.runner, "darwin").bootKey()).toBe("{ sec = 1 }");
  });
});
