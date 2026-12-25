import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Platform, tunnelCommands, tunnelServiceFile } from "../service.ts";
import { fakeRunner, tempFolder } from "./testkit.ts";
import type { Passes } from "./session-health.ts";
import {
  CALM,
  LargeAnswers,
  WATCH_POLICY,
  type WatchFacts,
  type WatchState,
  dropPin,
  runRestart,
  serviceTunnelWatch,
  watchTunnel,
} from "./tunnel-watchdog.ts";

const MINUTE = 60_000;
const stuck: Omit<WatchFacts, "now"> = { tunnel: "down", edge: true, installed: true, removed: false };

/** Runs one probe per entry, a minute apart, and returns the minutes at which the watchdog restarted. */
function restartsOf(probes: ReadonlyArray<Partial<WatchFacts>>, start: WatchState = CALM) {
  let state = start;
  const restarts: number[] = [];
  probes.forEach((probe, minute) => {
    const step = watchTunnel(state, { ...stuck, ...probe, now: minute * MINUTE });
    state = step.state;
    if (step.restart) restarts.push(minute);
  });
  return { restarts, state };
}

const times = (count: number, probe: Partial<WatchFacts> = {}) => Array.from({ length: count }, () => probe);

describe("the tunnel watchdog (K-603)", () => {
  it("never restarts for one probe with no connection that the next ready probe ends", () => {
    expect(restartsOf([{}, { tunnel: "ready" }, {}, { tunnel: "ready" }]).restarts).toEqual([]);
  });

  it("never restarts while the tunnel edge does not answer: the network is down, not cloudflared", () => {
    expect(restartsOf(times(10, { edge: false })).restarts).toEqual([]);
    expect(restartsOf(times(10, { edge: null })).restarts).toEqual([]);
  });

  it("restarts after two probes a minute apart, then waits 2, 5, 15, 30 and 60 minutes", () => {
    const { restarts, state } = restartsOf(times(240));
    expect(restarts).toEqual([1, 3, 8, 23, 53, 113, 173, 233]);
    expect(state.restarts).toBe(8);
  });

  it("needs the run to last the down time, not only two probes", () => {
    let step = watchTunnel(CALM, { ...stuck, now: 0 });
    step = watchTunnel(step.state, { ...stuck, now: 1000 });
    expect(step.restart).toBe(false);
    step = watchTunnel(step.state, { ...stuck, now: WATCH_POLICY.downMs });
    expect(step.restart).toBe(true);
  });

  it("resets backoff only after ready past quietUntil, keeps backoff on flapping and outages", () => {
    const outage = restartsOf([...times(5), ...times(3, { edge: false }), ...times(3)]);
    // Restart 3 waits 5 minutes after restart 2 at minute 3, although the outage broke the run.
    expect(outage.restarts).toEqual([1, 3, 9]);
    // A brief ready at minute 5 (before quietUntil at minute 8) does NOT reset backoff on a flapping tunnel.
    const flapping = restartsOf([...times(5), { tunnel: "ready" }, ...times(4)]);
    expect(flapping.restarts).toEqual([1, 3, 8]);
    // Staying ready past quietUntil (minute 8) resets backoff back to CALM.
    const afterQuiet = watchTunnel(flapping.state, {
      ...stuck,
      tunnel: "ready",
      now: flapping.state.quietUntil,
    });
    expect(afterQuiet.state).toEqual(CALM);
  });

  it("restarts a tunnel service that stopped, but not one with no metrics port", () => {
    expect(restartsOf(times(3, { tunnel: "stopped" })).restarts).toEqual([1]);
    expect(restartsOf(times(3, { tunnel: "unknown" })).restarts).toEqual([]);
  });

  it("never restarts a removed tunnel (K-615) or one that kitshn did not install", () => {
    expect(restartsOf(times(10, { removed: true })).restarts).toEqual([]);
    expect(restartsOf(times(10, { installed: false })).restarts).toEqual([]);
  });
});

describe("the restart of the tunnel service", () => {
  it("kickstarts the macOS agent, and loads it when it is not loaded", async () => {
    const { recover } = tunnelCommands("darwin", "/a/com.kitshn.tunnel.plist", 501);
    const loaded = fakeRunner();
    expect(await runRestart(loaded.runner, recover)).toEqual({ ok: true, output: "" });
    expect(loaded.commands()).toEqual(["launchctl kickstart -k gui/501/com.kitshn.tunnel"]);
    const unloaded = fakeRunner((command) => (command.includes("kickstart") ? { code: 113 } : undefined));
    expect(await runRestart(unloaded.runner, recover)).toEqual({ ok: true, output: "" });
    expect(unloaded.commands()).toEqual([
      "launchctl kickstart -k gui/501/com.kitshn.tunnel",
      "launchctl bootstrap gui/501 /a/com.kitshn.tunnel.plist",
    ]);
  });

  it("reports the step that failed", async () => {
    const { recover } = tunnelCommands("linux", "/u/kitshn-tunnel.service", 1000);
    const broken = fakeRunner(() => ({ code: 5, stderr: "Unit kitshn-tunnel.service not found.\n" }));
    expect(await runRestart(broken.runner, recover)).toEqual({
      ok: false,
      output:
        "systemctl --user restart kitshn-tunnel.service failed (5): Unit kitshn-tunnel.service not found.",
    });
  });

  it("times out a hung restart step so the watchdog never stays wedged", async () => {
    const { recover } = tunnelCommands("linux", "/u/kitshn-tunnel.service", 1000);
    const hung = {
      run: () => new Promise<never>(() => {}),
      stream: () => Promise.resolve(0),
    };
    const result = await runRestart(hung, recover, 30);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("timed out after 30ms");
  });
});

describe("large answers that get lost in the tunnel (#964)", () => {
  /** A machine that looks once a minute. `large`: what a large answer does on QUIC and on HTTP/2. */
  function machine(large: { quic: Passes; http2: Passes }, own = false, data = tempFolder()) {
    const box = { place: "boot-1 10.0.0.5" as string | null, small: true, http2: false, looks: 0, large };
    const changes: boolean[] = [];
    const lines: string[] = [];
    let minute = 0;
    const start = () =>
      new LargeAnswers({
        data,
        waitMs: 0,
        log: (line) => lines.push(line),
        large: async () => {
          box.looks++;
          return box.http2 ? box.large.http2 : box.large.quic;
        },
        small: async () => box.small,
        place: async () => box.place,
        http2: async (on) => {
          if (own || on === box.http2) return false;
          changes.push(on);
          box.http2 = on;
          return true;
        },
      });
    let answers = start();
    return {
      box,
      changes,
      lines,
      state: () => answers.state(),
      soon: () => answers.soon(),
      restart: () => (answers = start()),
      /** Lets this many minutes pass. */
      pass: async (minutes: number, ready = true) => {
        for (let i = 0; i < minutes; i++) await answers.look(ready, ++minute * MINUTE);
      },
    };
  }

  it("changes to HTTP/2 after three looks that lose only the large answer, and says since when", async () => {
    const { box, changes, state, pass, lines } = machine({ quic: "no", http2: "yes" });
    await pass(2);
    expect(box.looks).toBe(3);
    expect(changes).toEqual([true]);
    expect(state()).toEqual({ since: null, changedAt: 2 * MINUTE });
    await pass(60);
    expect(changes).toEqual([true]);
    expect(lines).toEqual([
      "large answers do not get through the tunnel, but small ones do",
      "the tunnel changed its protocol from QUIC to HTTP/2",
    ]);
  });

  it("changes nothing when small answers fail too, when a login answers, or without a tunnel", async () => {
    const network = machine({ quic: "no", http2: "yes" });
    network.box.small = false;
    const login = machine({ quic: "unsure", http2: "unsure" });
    const away = machine({ quic: "no", http2: "yes" });
    await Promise.all([network.pass(30), login.pass(30), away.pass(30, false)]);
    for (const each of [network, login, away]) {
      expect(each.changes).toEqual([]);
      expect(each.state()).toEqual({ since: null, changedAt: null });
    }
    expect(away.box.looks).toBe(0);
  });

  it("does not change for one lost answer, and looks every five minutes while all is well", async () => {
    const { box, changes, pass, soon } = machine({ quic: "yes", http2: "yes" });
    await pass(61);
    expect(box.looks).toBe(12);
    // A machine that woke does not wait for its time.
    soon();
    await pass(1);
    expect(box.looks).toBe(13);
    expect(changes).toEqual([]);
  });

  it("keeps HTTP/2 over a restart of the daemon, and goes back on a new network or a new start", async () => {
    for (const next of ["boot-1 192.168.1.7", "boot-2 10.0.0.5"]) {
      const { box, changes, pass, restart, state } = machine({ quic: "no", http2: "yes" });
      await pass(2);
      restart();
      await pass(10);
      expect(state().changedAt).toBe(2 * MINUTE);
      // No network, and one that goes again at once, are no new place.
      for (const each of [null, next, "boot-1 10.0.0.5"]) {
        box.place = each;
        await pass(1);
      }
      await pass(5);
      expect(changes).toEqual([true]);
      box.large = { quic: "yes", http2: "yes" };
      box.place = next;
      await pass(3);
      expect(changes).toEqual([true, false]);
      expect(state()).toEqual({ since: null, changedAt: null });
    }
  });

  it("changes once when HTTP/2 does not help, and never a protocol of the owner", async () => {
    const lost = machine({ quic: "no", http2: "no" });
    const own = machine({ quic: "no", http2: "no" }, true);
    await Promise.all([lost.pass(60), own.pass(60)]);
    expect(lost.changes).toEqual([true]);
    expect(lost.state()).toEqual({ since: 3 * MINUTE, changedAt: 2 * MINUTE });
    expect(own.state()).toEqual({ since: 2 * MINUTE, changedAt: null });
    lost.box.large = own.box.large = { quic: "yes", http2: "yes" };
    await Promise.all([lost.pass(6), own.pass(6)]);
    expect(lost.state().since).toBeNull();
    expect(own.state().since).toBeNull();
  });

  it.each(["linux", "darwin", "win32"] as const)(
    "sets and removes the protocol in the %s service",
    async (platform) => {
      const encoding = platform === "win32" ? "utf16le" : "utf8";
      const file = join(tempFolder(), "tunnel-service");
      const text = (...args: string[]) =>
        (platform === "win32" ? "\ufeff" : "") +
        tunnelServiceFile(platform, "/d/cloudflared", "/d/token", { USERNAME: "ya" }, [
          "--metrics",
          "127.0.0.1:1",
          ...args,
        ]);
      writeFileSync(file, text(), encoding);
      const fake = fakeRunner();
      const watch = serviceTunnelWatch(platform, file, 501, fake.runner);
      const restart = tunnelCommands(platform, file, 501).restart.map((step) => step.argv.join(" "));
      expect(await watch.http2(true)).toBe(true);
      expect(readFileSync(file, encoding)).toBe(text("--protocol", "http2"));
      expect(fake.commands()).toEqual(restart);
      // It has one already, whoever set it.
      expect(await watch.http2(true)).toBe(false);
      expect(await watch.http2(false)).toBe(true);
      expect(readFileSync(file, encoding)).toBe(text());
      expect(await watch.http2(false)).toBe(false);
      expect(fake.commands()).toEqual([...restart, ...restart]);
    },
  );
});

describe("the edge pin that kitshn 2 left (K-632)", () => {
  const METRICS = ["--metrics", "127.0.0.1:49152"];
  const PIN = ["--edge", "198.51.100.7:7844", "--edge", "198.51.100.8:7844", "--protocol", "http2"];
  const pinned = '{"pin":{"region":"region1.v2.argotunnel.com","edges":["198.51.100.7","198.51.100.8"]}}';

  /** A machine with a tunnel service of `platform`, as `kitshn service install` wrote it with these arguments. */
  function machine(platform: Platform, args: readonly string[], pin: string | null) {
    const data = tempFolder();
    const encoding = platform === "win32" ? "utf16le" : "utf8";
    const mark = platform === "win32" ? "\ufeff" : "";
    const file = (tunnelArgs: readonly string[]) =>
      mark + tunnelServiceFile(platform, "/d/cloudflared", "/d/token", { USERNAME: "ya" }, tunnelArgs);
    const tunnelService = join(data, "tunnel-service");
    writeFileSync(tunnelService, file(args), encoding);
    if (pin !== null) writeFileSync(join(data, "tunnel-pin.json"), pin);
    const lines: string[] = [];
    return {
      data,
      file,
      lines,
      service: () => readFileSync(tunnelService, encoding),
      hasPinFile: () => existsSync(join(data, "tunnel-pin.json")),
      restart: tunnelCommands(platform, tunnelService, 501).restart.map((step) => step.argv.join(" ")),
      drop: (fake: ReturnType<typeof fakeRunner>) =>
        dropPin(platform, { data, tunnelService }, 501, fake.runner, (line) => void lines.push(line)),
    };
  }

  it.each(["linux", "darwin", "win32"] as const)(
    "takes the pin out of the %s service, restarts the tunnel, and does nothing the second time",
    async (platform) => {
      const { drop, service, file, hasPinFile, restart } = machine(platform, [...METRICS, ...PIN], pinned);
      expect(service()).toContain("198.51.100.8:7844");
      const first = fakeRunner();
      await drop(first);
      expect(service()).toBe(file(METRICS));
      expect(first.commands()).toEqual(restart);
      expect(hasPinFile()).toBe(false);
      const second = fakeRunner();
      await drop(second);
      expect(second.commands()).toEqual([]);
    },
  );

  it("takes out a pin that only the service has", async () => {
    const { drop, service, file, restart } = machine("linux", [...METRICS, ...PIN], '{"pin":null}');
    const fake = fakeRunner();
    await drop(fake);
    expect(service()).toBe(file(METRICS));
    expect(fake.commands()).toEqual(restart);
  });

  it("restarts again at the next start when a restart failed", async () => {
    const { drop, service, file, hasPinFile, restart, lines } = machine(
      "linux",
      [...METRICS, ...PIN],
      pinned,
    );
    await drop(fakeRunner(() => ({ code: 1, stderr: "no bus" })));
    expect(hasPinFile()).toBe(true);
    expect(lines[0]).toContain("no bus");
    const next = fakeRunner();
    await drop(next);
    expect(next.commands()).toEqual(restart);
    expect(service()).toBe(file(METRICS));
    expect(hasPinFile()).toBe(false);
  });

  it("never restarts a tunnel with no pin, and keeps an owner's own flags", async () => {
    const own = [...METRICS, "--protocol", "http2"];
    for (const pin of ['{"pin":null,"faster":"region1.v2.argotunnel.com"}', null]) {
      const { drop, service, file, hasPinFile } = machine("linux", own, pin);
      const fake = fakeRunner();
      await drop(fake);
      expect(fake.commands()).toEqual([]);
      expect(service()).toBe(file(own));
      expect(hasPinFile()).toBe(false);
    }
  });

  it("never brings a removed tunnel back (K-615)", async () => {
    const { data, drop } = machine("linux", [...METRICS, ...PIN], pinned);
    writeFileSync(join(data, "tunnel-removed"), "");
    const fake = fakeRunner();
    await drop(fake);
    expect(fake.commands()).toEqual([]);
  });
});
