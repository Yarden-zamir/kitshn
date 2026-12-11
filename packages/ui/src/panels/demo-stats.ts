// The demo metrics of `?demo=1`: 24 hours of deterministic samples per card, deploy markers, one preview with a
// shared cap that ran out of memory, and one unhealthy app. The shape depends on the sample index only, so captures
// look the same on every run; only the timestamps follow the clock.
import type {
  CardHealth,
  CardId,
  ComposeSample,
  DeployMarker,
  PlaceSample,
  PreviewLimitsView,
  StatsOpOutput,
  StatsWindow,
} from "@kitshn/core/client";
import { STATS_WINDOWS } from "@kitshn/core/client";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import type { StatsSource } from "./source.ts";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const POINTS = 120;

/** The health that the demo map draws as badges, and that `compose.stats` answers. */
export const demoHealth = (now: number): Readonly<Record<string, CardHealth>> => ({
  "pr-88": { state: "oom-killed", since: now - 47 * 60_000, service: "web", restarts: 2, exitCode: 137 },
  riffle: { state: "unhealthy", since: now - 12 * 60_000, service: "web", restarts: 0, exitCode: null },
});

/** The demo preview of riffle and its shared cap. */
export const DEMO_PREVIEW_LIMITS: PreviewLimitsView = {
  group: "riffle" as CardId,
  cpus: 1,
  memoryBytes: 256 * MIB,
  mode: "systemd",
  effective: { cpus: 1, memoryBytes: 256 * MIB },
  warning: null,
};

/** A smooth wave in 0..1 from the index of a sample, with a phase per series, and a little fixed noise. */
const wave = (index: number, period: number, phase: number) => {
  const noise = ((index * 9301 + 49297) % 233280) / 233280;
  return 0.42 + 0.4 * Math.sin((index / (period * 9)) * Math.PI * 2 + phase) + 0.18 * noise;
};

interface ComposeProfile {
  readonly cpu: (index: number) => number;
  readonly mem: (index: number) => number;
  readonly limit: number;
  /** Where the deploys fall, as fractions of the window. */
  readonly deploys: readonly number[];
}

const PROFILES: Readonly<Record<string, ComposeProfile>> = {
  riffle: {
    cpu: (i) => 6 + 18 * wave(i, 37, 0.4) + (i % 29 === 7 ? 30 : 0),
    mem: (i) => 180 * MIB + 70 * MIB * wave(i, 61, 1.1),
    limit: 0,
    deploys: [0.34, 0.81],
  },
  jellyfin: {
    cpu: (i) => 20 + 60 * wave(i, 23, 2) + (i % 17 === 5 ? 70 : 0),
    mem: (i) => 1.2 * GIB + 0.5 * GIB * wave(i, 41, 0.2),
    limit: 2 * GIB,
    deploys: [0.12],
  },
  // Its memory climbs to the shared cap of the previews, the kernel kills it, and it starts again.
  "pr-88": {
    cpu: (i) => 15 + 25 * wave(i, 19, 0.9),
    mem: (i) => Math.min(256 * MIB, 90 * MIB + ((i % 40) / 39) * 190 * MIB),
    limit: 0,
    deploys: [0.6],
  },
};

const timesOf = (now: number, window: StatsWindow) => {
  const windowMs = STATS_WINDOWS[window];
  const intervalMs = Math.ceil(windowMs / POINTS);
  return {
    intervalMs,
    at: (index: number) => now - (POINTS - 1 - index) * intervalMs,
    deploys: (fractions: readonly number[]): DeployMarker[] =>
      fractions.map((fraction, index) => ({
        jobId: `demo-deploy-${index + 1}`,
        at: Math.round(now - windowMs + fraction * windowMs),
        endedAt: Math.round(now - windowMs + fraction * windowMs) + 42_000,
        state: "succeeded",
      })),
  };
};

/**
 * The steps of one window in a virtual series of `POINTS * 24` steps over 24 hours: 24h takes every 24th step, 6h
 * every 6th step of its last quarter, and 1h each of the last `POINTS`. So a narrower window zooms into the same line.
 */
const indexesOf = (window: StatsWindow) => {
  const stride = STATS_WINDOWS[window] / STATS_WINDOWS["1h"];
  return Array.from({ length: POINTS }, (_, index) => POINTS * 24 - POINTS * stride + index * stride);
};

export function demoStats(
  wait: () => Promise<unknown>,
  placeOf: (cardId: CardId) => CardId | null,
  online: (placeId: CardId) => boolean,
): StatsSource {
  const offline = (placeId: CardId) =>
    new PluginOpRefused(
      `The machine ${placeId} is offline, or its daemon is older than metrics (protocol 4.1).`,
    );
  return {
    async compose(cardId, window) {
      await wait();
      const placeId = placeOf(cardId) ?? ("studio" as CardId);
      if (!online(placeId)) throw offline(placeId);
      const now = Date.now();
      const profile = PROFILES[cardId] ?? PROFILES["riffle"]!;
      const times = timesOf(now, window);
      const samples: ComposeSample[] = indexesOf(window).map((step, index) => ({
        at: times.at(index),
        cpuPct: Math.round(profile.cpu(step) * 10) / 10,
        memUsedBytes: Math.round(profile.mem(step)),
        memLimitBytes: profile.limit,
      }));
      const health = demoHealth(now)[cardId] ?? null;
      const last = samples.at(-1)!;
      return {
        cardId,
        placeId,
        window,
        intervalMs: times.intervalMs,
        samples,
        containers: [
          {
            name: `${cardId}-web-1`,
            service: health?.service ?? "web",
            state: "running",
            health: health?.state === "unhealthy" ? "unhealthy" : null,
            restarts: health?.restarts ?? 0,
            exitCode: health?.exitCode ?? 0,
            oomKilled: health?.state === "oom-killed",
            startedAt: now - 47 * 60_000,
            cpuPct: last.cpuPct,
            memUsedBytes: last.memUsedBytes,
            memLimitBytes: profile.limit,
          },
        ],
        health,
        previewLimits: cardId === "pr-88" ? DEMO_PREVIEW_LIMITS : null,
        deploys: times.deploys(profile.deploys),
      } satisfies StatsOpOutput<"compose.stats">;
    },
    async place(cardId, window) {
      await wait();
      if (!online(cardId)) throw offline(cardId);
      const now = Date.now();
      const times = timesOf(now, window);
      const samples: PlaceSample[] = indexesOf(window).map((step, index) => ({
        at: times.at(index),
        cpuPct: Math.round((12 + 40 * wave(step, 31, 0.3) + (step % 23 === 11 ? 35 : 0)) * 10) / 10,
        memUsedBytes: Math.round(6 * GIB + 3 * GIB * wave(step, 53, 1.7)),
        diskUsedBytes: Math.round(312 * GIB + (step / (POINTS * 24)) * 6 * GIB),
        diskTotalBytes: 512 * GIB,
      }));
      return {
        cardId,
        window,
        intervalMs: times.intervalMs,
        cpuCores: 8,
        memTotalBytes: 16 * GIB,
        samples,
        deploys: times.deploys([0.12, 0.34, 0.6, 0.81]),
      } satisfies StatsOpOutput<"place.stats">;
    },
  };
}
