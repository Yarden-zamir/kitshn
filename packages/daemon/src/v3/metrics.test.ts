import type { ContainerSnapshot, DeploySlot } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  ComposeMetricsRing,
  DiskWatch,
  HealthTracker,
  MAX_TRACKED_CARDS,
  METRICS_INTERVAL_MS,
  Metrics,
  PlaceMetricsRing,
  RING_CAPACITY,
  parseSize,
  type HostReading,
} from "./metrics.ts";
import { C, fakeRunner } from "./testkit.ts";

const container = (patch: Partial<ContainerSnapshot> = {}): ContainerSnapshot => ({
  name: "shop-web-1",
  service: "web",
  state: "running",
  health: null,
  restarts: 0,
  exitCode: 0,
  oomKilled: false,
  startedAt: 1,
  cpuPct: 1,
  memUsedBytes: 100,
  memLimitBytes: 0,
  ...patch,
});

const host = (busy = 0): HostReading => ({
  cpu: { idle: 1000 - busy, total: 1000 },
  cores: 4,
  memTotalBytes: 8e9,
  memUsedBytes: 2e9,
  diskTotalBytes: 100e9,
  diskUsedBytes: 40e9,
});

describe("metric rings", () => {
  it("keep 24 hours in fixed typed arrays: about 104 KB for a machine and 81 KB for an app", () => {
    expect(new PlaceMetricsRing().byteLength).toBeLessThanOrEqual(110 * 1024);
    expect(new ComposeMetricsRing().byteLength).toBeLessThanOrEqual(80 * 1024);
    const ring = new ComposeMetricsRing(4);
    for (let at = 1; at <= 6; at++) ring.push(at, { cpuPct: at, memUsedBytes: at, memLimitBytes: 0 });
    expect(ring.size).toBe(4);
    expect(ring.slice(6, 10, 10, 1).samples.map((sample) => sample.at)).toEqual([3, 4, 5, 6]);
  });

  it("downsample with the highest CPU and memory of a bucket, and the last disk", () => {
    const ring = new PlaceMetricsRing(RING_CAPACITY);
    const start = 1_000_000;
    // Four samples, two buckets of two: a spike in the first sample of the first bucket must survive.
    const values = [
      { cpuPct: 90, memUsedBytes: 500, diskUsedBytes: 10, diskTotalBytes: 100 },
      { cpuPct: 5, memUsedBytes: 100, diskUsedBytes: 11, diskTotalBytes: 100 },
      { cpuPct: 7, memUsedBytes: 300, diskUsedBytes: 12, diskTotalBytes: 100 },
      { cpuPct: 3, memUsedBytes: 200, diskUsedBytes: 13, diskTotalBytes: 100 },
    ];
    values.forEach((value, index) => ring.push(start + index * METRICS_INTERVAL_MS, value));
    const now = start + 3 * METRICS_INTERVAL_MS;
    const { intervalMs, samples } = ring.slice(now, 4 * METRICS_INTERVAL_MS, 2);
    expect(intervalMs).toBe(2 * METRICS_INTERVAL_MS);
    expect(samples).toEqual([
      {
        at: start + METRICS_INTERVAL_MS,
        cpuPct: 90,
        memUsedBytes: 500,
        diskUsedBytes: 11,
        diskTotalBytes: 100,
      },
      { at: now, cpuPct: 7, memUsedBytes: 300, diskUsedBytes: 13, diskTotalBytes: 100 },
    ]);
  });

  it("reads the sizes of docker stats", () => {
    expect(parseSize("12.5MiB")).toBe(12.5 * 1024 * 1024);
    expect(parseSize("1.2GB")).toBe(1.2e9);
    expect(parseSize(" 0B ")).toBe(0);
    expect(parseSize("--")).toBe(0);
  });
});

describe("health tracker", () => {
  it("ranks OOM over a crash loop over unhealthy, and sends a problem once", () => {
    const tracker = new HealthTracker();
    const shop = C("shop");
    expect(tracker.observe(shop, [container()], 10)).toBeUndefined();
    expect(tracker.observe(shop, [container({ health: "unhealthy" })], 20)).toMatchObject({
      state: "unhealthy",
      service: "web",
    });
    // The same state again sends nothing.
    expect(tracker.observe(shop, [container({ health: "unhealthy" })], 30)).toBeUndefined();
    const looping = container({ name: "shop-worker-1", state: "restarting", restarts: 3, exitCode: 1 });
    expect(tracker.observe(shop, [container({ health: "unhealthy" }), looping], 40)?.state).toBe(
      "crash-loop",
    );
    expect(tracker.observe(shop, [looping, container({ oomKilled: true, exitCode: 137 })], 50)).toMatchObject(
      {
        state: "oom-killed",
        exitCode: 137,
      },
    );
  });

  it("calls three starts in five minutes a crash loop, even with a low restart count", () => {
    const tracker = new HealthTracker();
    const shop = C("shop");
    const failing = (startedAt: number) => container({ state: "exited", exitCode: 1, startedAt });
    tracker.observe(shop, [failing(1)], 1);
    tracker.observe(shop, [failing(60_000)], 60_000);
    tracker.observe(shop, [failing(120_000)], 120_000);
    expect(tracker.observe(shop, [failing(180_000)], 180_000)?.state).toBe("crash-loop");
  });

  it("clears a problem after one more clean tick, or at once on a deploy", () => {
    const tracker = new HealthTracker();
    const shop = C("shop");
    tracker.observe(shop, [container({ health: "unhealthy" })], 1);
    expect(tracker.observe(shop, [container()], 2)).toBeUndefined();
    expect(tracker.observe(shop, [container({ health: "unhealthy" })], 3)).toBeUndefined();
    expect(tracker.observe(shop, [container()], 4)).toBeUndefined();
    expect(tracker.observe(shop, [container()], 5)).toBeNull();
    expect(tracker.snapshot()).toEqual({});
    tracker.observe(shop, [container({ state: "exited", exitCode: 2 })], 6);
    expect(tracker.snapshot()).toMatchObject({ shop: { state: "stopped" } });
    expect(tracker.deployed(shop)).toBeNull();
    expect(tracker.deployed(shop)).toBeUndefined();
  });

  it("does not call an app stopped for a one-shot service that exited 0 while others run", () => {
    const tracker = new HealthTracker();
    const migrate = container({ name: "shop-migrate-1", service: "migrate", state: "exited", exitCode: 0 });
    expect(tracker.observe(C("shop"), [container(), migrate], 1)).toBeUndefined();
    expect(tracker.observe(C("shop"), [migrate], 2)?.state).toBe("stopped");
  });
});

describe("a disk that is nearly full", () => {
  const GB = 1e9;
  const watch = () => {
    const disk = new DiskWatch();
    return (freeGb: number, now = 0) => disk.observe((315 - freeGb) * GB, 315 * GB, now);
  };

  it("shows below 10 % free and stays until 15 % are free again", () => {
    const at = watch();
    expect(at(40)).toBeUndefined();
    expect(at(22, 5)).toEqual([
      {
        kind: "machine_disk",
        severity: "warning",
        since: 5,
        detail: "Disk nearly full: 22 GB of 315 GB free.",
      },
    ]);
    // 12 % and 14 %: more than where it began, and not enough to end it. It keeps its start.
    expect(at(38, 9)?.[0]).toMatchObject({ since: 5, detail: expect.stringContaining("38 GB of") });
    expect(at(46, 10)?.[0]).toMatchObject({ since: 5, detail: expect.stringContaining("46 GB of") });
    expect(at(48, 11)).toEqual([]);
    expect(at(46, 12)).toBeUndefined();
    expect(at(30, 13)?.[0]).toMatchObject({ since: 13 });
  });

  it("says something new only for another percent, as each report is a write in kitshn", () => {
    const at = watch();
    expect(at(22)).toHaveLength(1);
    expect([at(21.9), at(21.5), at(20)]).toEqual([undefined, undefined, undefined]);
    expect(at(18)).toHaveLength(1);
  });

  it("says nothing about a disk that cannot be read", () => {
    expect(new DiskWatch().observe(0, 0, 0)).toBeUndefined();
  });
});

describe("metrics collector", () => {
  /** `slot`: the apps run in that blue/green slot, so their project is `<card>-<slot>`. */
  function collector(apps: () => string[], slot?: DeploySlot) {
    const projectOf = (card: string) => (slot === undefined ? card : `${card}-${slot}`);
    const { runner, commands } = fakeRunner((command) => {
      if (command.startsWith("docker ps"))
        // In a slot, `yyy888` is a leftover of the project from before slots, which no longer serves.
        return {
          stdout: `abc123\t${projectOf("shop")}\nzzz999\tforeign\n${slot === undefined ? "" : "yyy888\tshop\n"}`,
        };
      if (command.startsWith("docker stats"))
        return { stdout: '{"ID":"abc123","CPUPerc":"12.5%","MemUsage":"64MiB / 1GiB"}\n' };
      if (command.startsWith("docker inspect"))
        return {
          stdout: JSON.stringify([
            {
              Id: "abc123full",
              Name: "/shop-web-1",
              RestartCount: 0,
              State: { Status: "running", OOMKilled: true, ExitCode: 137, StartedAt: "2026-01-01T00:00:00Z" },
              Config: {
                Labels: {
                  "com.docker.compose.project": projectOf("shop"),
                  "com.docker.compose.service": "web",
                },
              },
              HostConfig: { Memory: 268435456 },
            },
          ]),
        };
    });
    const health: unknown[] = [];
    let now = 1_000_000;
    const metrics = new Metrics({
      runner,
      apps: () => new Map(apps().map((card) => [projectOf(card), C(card)])),
      onHealth: (cardId, change) => health.push([cardId, change?.state ?? null]),
      host: () => host(250),
      now: () => (now += METRICS_INTERVAL_MS),
    });
    return { metrics, commands, health };
  }

  it("runs no Docker command while the machine has no Compose app", async () => {
    const { metrics, commands } = collector(() => []);
    await metrics.tick();
    await metrics.tick();
    expect(commands()).toEqual([]);
    expect(metrics.placeStats(3_600_000, 120).samples).toHaveLength(2);
  });

  it("runs at most three Docker commands a tick, and never two ticks at once", async () => {
    const { metrics, commands, health } = collector(() => ["shop"]);
    await Promise.all([metrics.tick(), metrics.tick()]);
    expect(commands()).toHaveLength(3);
    expect(commands()[1]).toContain("abc123");
    expect(commands()[1]).not.toContain("zzz999");
    expect(health).toEqual([["shop", "oom-killed"]]);
    const stats = metrics.composeStats(C("shop"), 3_600_000, 120);
    expect(stats.samples[0]).toMatchObject({
      cpuPct: 12.5,
      memUsedBytes: 64 * 1024 * 1024,
      memLimitBytes: 268435456,
    });
    expect(stats.containers[0]).toMatchObject({ service: "web", oomKilled: true });
    metrics.remove(C("shop"));
    expect(health.at(-1)).toEqual(["shop", null]);
    expect(metrics.trackedCards).toBe(0);
  });

  it("reads a blue/green app from the project of its active slot, under its card", async () => {
    const { metrics, commands } = collector(() => ["shop"], "b");
    await metrics.tick();
    expect(commands()[1]).toContain("abc123");
    expect(commands()[1]).not.toContain("yyy888");
    expect(metrics.composeStats(C("shop"), 3_600_000, 120).samples[0]).toMatchObject({ cpuPct: 12.5 });
  });

  it("tracks at most MAX_TRACKED_CARDS apps and drops one with no sample in 24 hours", async () => {
    const { metrics } = collector(() => ["shop"]);
    await metrics.tick();
    expect(metrics.trackedCards).toBe(1);
    metrics.sweep(Date.now() + 2 * 86_400_000 + 10_000_000);
    expect(metrics.trackedCards).toBe(0);
    expect(MAX_TRACKED_CARDS).toBe(128);
  });
});
