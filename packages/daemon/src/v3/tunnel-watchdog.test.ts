import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Platform, tunnelCommands, tunnelServiceFile } from "../service.ts";
import { fakeRunner, tempFolder } from "./testkit.ts";
import {
  CALM,
  WATCH_POLICY,
  type WatchFacts,
  type WatchState,
  dropPin,
  runRestart,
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
