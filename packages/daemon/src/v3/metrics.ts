// Machine metrics and Compose health (docs/v3/architecture.md section 4). The daemon samples every 30 s and keeps
// 24 hours in typed-array rings in memory, never on disk and never in SQLite. The Worker reads a window with `stats`
// on demand, so an idle map costs nothing. Health goes out only on a change of state (`HealthTracker`).
//
// Docker cost: with no Compose app on the machine, a tick runs no program at all. With apps, it runs at most three:
// `docker ps`, `docker stats --no-stream` and `docker inspect`, and a slow tick never overlaps the next one.
import {
  healthRank,
  storageText,
  type CardHealth,
  type CardIssue,
  type CardHealthState,
  type CardId,
  type ComposeStatsData,
  type ContainerSnapshot,
  type PlaceStatsData,
  type PreviewLimitsView,
} from "@kitshn/core/client";
import { cpus, freemem, totalmem } from "node:os";
import { readFileSync, statfsSync } from "node:fs";
import type { Runner } from "./run.ts";

/** How often the daemon samples. */
export const METRICS_INTERVAL_MS = 30_000;
/** 24 hours of samples at `METRICS_INTERVAL_MS`. */
export const RING_CAPACITY = 2880;
/** The Compose apps whose samples the daemon keeps; past it, the one that ran longest ago goes. */
export const MAX_TRACKED_CARDS = 128;
/** A card with no sample for this long goes at the hourly sweep. */
export const INACTIVE_MS = 24 * 3_600_000;
/** `crash-loop`: this many starts of one container in `CRASH_WINDOW_MS`, or this restart count. */
export const CRASH_STARTS = 3;
export const CRASH_WINDOW_MS = 5 * 60_000;
const SWEEP_MS = 3_600_000;

/** How a field of a bucket comes from its samples: the highest one keeps a spike; the last one keeps a level. */
type Agg = "max" | "last";
type FieldSpec = { readonly agg: Agg; readonly float32?: true };

/** A fixed ring of samples, one typed array per field, so 24 hours of one series stay under 120 KB. */
export class MetricRing<F extends string> {
  readonly #at: Float64Array;
  readonly #values: Record<F, Float32Array | Float64Array>;
  #head = 0;
  #size = 0;

  constructor(
    readonly fields: Readonly<Record<F, FieldSpec>>,
    readonly capacity = RING_CAPACITY,
  ) {
    this.#at = new Float64Array(capacity);
    this.#values = Object.fromEntries(
      (Object.keys(fields) as F[]).map((name) => [
        name,
        fields[name].float32 ? new Float32Array(capacity) : new Float64Array(capacity),
      ]),
    ) as Record<F, Float32Array | Float64Array>;
  }

  get size() {
    return this.#size;
  }

  get byteLength() {
    return (
      this.#at.byteLength +
      Object.values<Float32Array | Float64Array>(this.#values).reduce(
        (sum, array) => sum + array.byteLength,
        0,
      )
    );
  }

  /** The time of the newest sample, or null. */
  get lastAt(): number | null {
    return this.#size === 0 ? null : this.#at[(this.#head - 1 + this.capacity) % this.capacity]!;
  }

  push(at: number, values: Readonly<Record<F, number>>) {
    this.#at[this.#head] = at;
    for (const name of Object.keys(this.fields) as F[]) this.#values[name][this.#head] = values[name];
    this.#head = (this.#head + 1) % this.capacity;
    this.#size = Math.min(this.#size + 1, this.capacity);
  }

  /**
   * The samples of the last `windowMs`, in at most `maxPoints` buckets of equal width (never narrower than
   * `minIntervalMs`) that end at `now`. Each bucket takes the time of its last sample. Empty buckets are left out.
   */
  slice(
    now: number,
    windowMs: number,
    maxPoints: number,
    minIntervalMs = METRICS_INTERVAL_MS,
  ): { readonly intervalMs: number; readonly samples: Array<{ at: number } & Record<F, number>> } {
    const intervalMs = Math.max(minIntervalMs, Math.ceil(windowMs / Math.max(1, maxPoints)));
    const start = now - windowMs;
    const names = Object.keys(this.fields) as F[];
    const samples: Array<{ at: number } & Record<F, number>> = [];
    let bucket = -1;
    let current: ({ at: number } & Record<F, number>) | null = null;
    for (let index = 0; index < this.#size; index++) {
      const slot = (this.#head - this.#size + index + this.capacity) % this.capacity;
      const at = this.#at[slot]!;
      if (at <= start || at > now) continue;
      // Buckets end at `now`, so the newest bucket is always a whole one.
      const next = maxPoints - 1 - Math.floor((now - at) / intervalMs);
      if (next < 0) continue;
      if (current === null || next !== bucket) {
        bucket = next;
        current = { at } as { at: number } & Record<F, number>;
        for (const name of names) (current as Record<F, number>)[name] = this.#values[name][slot]!;
        samples.push(current);
        continue;
      }
      current.at = at;
      for (const name of names) {
        const value = this.#values[name][slot]!;
        const target = current as Record<F, number>;
        target[name] = this.fields[name].agg === "max" ? Math.max(target[name], value) : value;
      }
    }
    return { intervalMs, samples };
  }
}

const placeFields = {
  cpuPct: { agg: "max", float32: true },
  memUsedBytes: { agg: "max" },
  diskUsedBytes: { agg: "last" },
  diskTotalBytes: { agg: "last" },
} as const satisfies Record<string, FieldSpec>;
const composeFields = {
  cpuPct: { agg: "max", float32: true },
  memUsedBytes: { agg: "max" },
  memLimitBytes: { agg: "last" },
} as const satisfies Record<string, FieldSpec>;

/** About 104 KB: 24 hours of the CPU, memory and disk of the machine. */
export class PlaceMetricsRing extends MetricRing<keyof typeof placeFields> {
  constructor(capacity = RING_CAPACITY) {
    super(placeFields, capacity);
  }
}
/** About 81 KB per app: 24 hours of the CPU and memory of its containers together. */
export class ComposeMetricsRing extends MetricRing<keyof typeof composeFields> {
  latestContainers: readonly ContainerSnapshot[] = [];
  constructor(capacity = RING_CAPACITY) {
    super(composeFields, capacity);
  }
}

/** The worst state of one container. */
export function containerState(container: ContainerSnapshot, starts: number): CardHealthState {
  if (container.oomKilled) return "oom-killed";
  const failing =
    container.state === "restarting" || (container.state === "exited" && (container.exitCode ?? 0) !== 0);
  if (failing && (container.restarts >= CRASH_STARTS || starts >= CRASH_STARTS)) return "crash-loop";
  if (container.health === "unhealthy") return "unhealthy";
  if (container.state === "restarting") return "restarting";
  // A paused container is a backup that quiesces the app, not a problem.
  if (container.state === "exited" || container.state === "dead" || container.state === "created")
    return "stopped";
  return "healthy";
}

/**
 * The health of each Compose app, sent only on a change. A worse state goes out at once. A better one (a recovery, or
 * a milder problem) goes out once it holds for one more tick, so a container that flaps does not flap the map. A
 * successful deploy clears a problem at once. The same state twice sends nothing.
 */
export class HealthTracker {
  readonly #published = new Map<CardId, CardHealth>();
  /** A milder state seen once, which goes out if the next tick sees it too. */
  readonly #pending = new Map<CardId, CardHealthState>();
  /** The starts of each container in the last `CRASH_WINDOW_MS`, from changes of its `startedAt`. */
  readonly #starts = new Map<string, { last: number | null; at: number[] }>();

  /** The new health of the card when it changed (null: healthy), else undefined. */
  observe(
    cardId: CardId,
    containers: readonly ContainerSnapshot[],
    now: number,
  ): CardHealth | null | undefined {
    let worst: { state: CardHealthState; container: ContainerSnapshot | null } = {
      state: containers.length === 0 ? "stopped" : "healthy",
      container: null,
    };
    // A one-shot service (a migration) exits 0 by design: it stops the app only when nothing else runs.
    const anyRunning = containers.some((each) => each.state === "running");
    for (const container of containers) {
      const state = containerState(container, this.#startsOf(cardId, container, now));
      if (state === "stopped" && anyRunning && container.exitCode === 0) continue;
      if (healthRank(state) < healthRank(worst.state)) worst = { state, container };
    }
    const published = this.#published.get(cardId);
    const before: CardHealthState = published?.state ?? "healthy";
    if (worst.state === before) {
      this.#pending.delete(cardId);
      return undefined;
    }
    const worse = healthRank(worst.state) < healthRank(before);
    if (!worse && this.#pending.get(cardId) !== worst.state) {
      this.#pending.set(cardId, worst.state);
      return undefined;
    }
    this.#pending.delete(cardId);
    if (worst.state === "healthy") {
      this.#published.delete(cardId);
      return null;
    }
    const health: CardHealth = {
      state: worst.state,
      since: now,
      service: worst.container?.service ?? null,
      restarts: worst.container?.restarts ?? 0,
      // Docker keeps the last exit code while a container runs again; 0 then says nothing.
      exitCode:
        worst.container?.state === "running" && worst.container.exitCode === 0
          ? null
          : (worst.container?.exitCode ?? null),
    };
    this.#published.set(cardId, health);
    return health;
  }

  /** A deploy of the card succeeded: a problem clears at once. Null when one cleared, else undefined. */
  deployed(cardId: CardId): null | undefined {
    this.#pending.delete(cardId);
    return this.#published.delete(cardId) ? null : undefined;
  }

  /** The card went away. Null when it had a problem, so the Worker drops it too. */
  remove(cardId: CardId): null | undefined {
    for (const key of this.#starts.keys()) if (key.startsWith(`${cardId}/`)) this.#starts.delete(key);
    return this.deployed(cardId);
  }

  get(cardId: CardId): CardHealth | null {
    return this.#published.get(cardId) ?? null;
  }

  /** Every card with a problem, for `card-health-sync`. */
  snapshot(): Record<CardId, CardHealth> {
    return Object.fromEntries(this.#published) as Record<CardId, CardHealth>;
  }

  #startsOf(cardId: CardId, container: ContainerSnapshot, now: number): number {
    const key = `${cardId}/${container.name}`;
    const entry = this.#starts.get(key) ?? { last: container.startedAt, at: [] };
    if (container.startedAt !== null && entry.last !== null && container.startedAt !== entry.last)
      entry.at.push(container.startedAt);
    entry.last = container.startedAt;
    entry.at = entry.at.filter((at) => now - at <= CRASH_WINDOW_MS);
    this.#starts.set(key, entry);
    return entry.at.length;
  }
}

/** One reading of the host. `cpu` holds cumulative times, so a tick takes the difference to the last one. */
export interface HostReading {
  readonly cpu: { readonly idle: number; readonly total: number };
  readonly cores: number;
  readonly memTotalBytes: number;
  readonly memUsedBytes: number;
  readonly diskTotalBytes: number;
  readonly diskUsedBytes: number;
}

/**
 * Reads the host with no program. Memory on Linux is `MemTotal - MemAvailable` of `/proc/meminfo`, which leaves the
 * page cache out; elsewhere it is `totalmem - freemem`. Disk is the file system of the data folder.
 */
export function readHost(data: string): HostReading {
  const all = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of all) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  const memTotalBytes = totalmem();
  let memUsedBytes = memTotalBytes - freemem();
  if (process.platform === "linux") {
    try {
      const info = readFileSync("/proc/meminfo", "utf8");
      const kib = (name: string) => {
        const line = info.split("\n").find((each) => each.startsWith(`${name}:`));
        return line === undefined ? null : Number.parseInt(line.slice(name.length + 1).trim(), 10) * 1024;
      };
      const available = kib("MemAvailable");
      const memTotal = kib("MemTotal");
      if (available !== null && memTotal !== null) memUsedBytes = memTotal - available;
    } catch {
      // Keep the portable reading.
    }
  }
  let diskTotalBytes = 0;
  let diskUsedBytes = 0;
  try {
    const fs = statfsSync(data);
    diskTotalBytes = fs.blocks * fs.bsize;
    diskUsedBytes = diskTotalBytes - fs.bavail * fs.bsize;
  } catch {
    // A file system that reports nothing reads as 0 of 0.
  }
  return {
    cpu: { idle, total },
    cores: all.length,
    memTotalBytes,
    memUsedBytes,
    diskTotalBytes,
    diskUsedBytes,
  };
}

const UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

/** A size of `docker stats`, such as `12.5MiB` or `1.2GB`; 0 when it reads as none. */
export function parseSize(text: string): number {
  const trimmed = text.trim();
  const unitStart = [...trimmed].findIndex((char) => !"0123456789.".includes(char));
  const number = Number.parseFloat(unitStart < 0 ? trimmed : trimmed.slice(0, unitStart));
  const unit = unitStart < 0 ? "b" : trimmed.slice(unitStart).trim().toLowerCase();
  const factor = UNITS[unit];
  return Number.isFinite(number) && factor !== undefined ? number * factor : 0;
}

interface InspectEntry {
  readonly Id?: string;
  readonly Name?: string;
  readonly RestartCount?: number;
  readonly State?: {
    readonly Status?: string;
    readonly OOMKilled?: boolean;
    readonly ExitCode?: number;
    readonly StartedAt?: string;
    readonly Health?: { readonly Status?: string } | null;
  };
  readonly Config?: { readonly Labels?: Readonly<Record<string, string>> | null };
  readonly HostConfig?: { readonly Memory?: number };
}

const PROJECT_LABEL = "com.docker.compose.project";
const SERVICE_LABEL = "com.docker.compose.service";

/** The containers of each tracked app, from at most three Docker commands. A failed command reads as no data. */
export async function readContainers(
  runner: Runner,
  apps: ReadonlySet<string>,
): Promise<Map<string, ContainerSnapshot[]>> {
  const result = new Map<string, ContainerSnapshot[]>();
  if (apps.size === 0) return result;
  const listed = await runner.run([
    "docker",
    "ps",
    "-a",
    "--no-trunc",
    "--filter",
    `label=${PROJECT_LABEL}`,
    "--format",
    `{{.ID}}\t{{.Label "${PROJECT_LABEL}"}}`,
  ]);
  if (listed.code !== 0) return result;
  const ids = listed.stdout
    .split("\n")
    .map((line) => line.trim().split("\t"))
    .filter(([id, project]) => id !== undefined && id !== "" && project !== undefined && apps.has(project))
    .map(([id]) => id!);
  for (const app of apps) result.set(app, []);
  if (ids.length === 0) return result;
  const [stats, inspected] = await Promise.all([
    runner.run(["docker", "stats", "--no-stream", "--no-trunc", "--format", "{{json .}}", ...ids]),
    runner.run(["docker", "inspect", ...ids]),
  ]);
  if (inspected.code !== 0) return result;
  const usage = new Map<string, { cpuPct: number; memUsedBytes: number }>();
  if (stats.code === 0)
    for (const line of stats.stdout.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const row = JSON.parse(line) as { ID?: string; CPUPerc?: string; MemUsage?: string };
        if (row.ID === undefined) continue;
        usage.set(row.ID, {
          cpuPct: Number.parseFloat(row.CPUPerc ?? "0") || 0,
          memUsedBytes: parseSize((row.MemUsage ?? "").split("/")[0] ?? ""),
        });
      } catch {
        // A line that is no JSON reads as no usage.
      }
    }
  let entries: InspectEntry[];
  try {
    entries = JSON.parse(inspected.stdout) as InspectEntry[];
  } catch {
    return result;
  }
  for (const entry of entries) {
    const labels = entry.Config?.Labels ?? {};
    const project = labels[PROJECT_LABEL];
    if (project === undefined || !apps.has(project)) continue;
    // Exclude kitshn's injected proxy sidecar (`kitshn-mesh`) from app health and resource totals.
    if (labels[SERVICE_LABEL] === "kitshn-mesh") continue;
    const id = entry.Id ?? "";
    const used = [...usage].find(([short]) => short !== "" && id.startsWith(short))?.[1];
    const started = Date.parse(entry.State?.StartedAt ?? "");
    result.get(project)!.push({
      name: (entry.Name ?? id).replace(/^\//, ""),
      service: labels[SERVICE_LABEL] ?? null,
      state: entry.State?.Status ?? "unknown",
      health: entry.State?.Health?.Status ?? null,
      restarts: entry.RestartCount ?? 0,
      exitCode: entry.State?.ExitCode ?? null,
      oomKilled: entry.State?.OOMKilled === true,
      // Docker gives `0001-01-01T00:00:00Z` for a container that never started.
      startedAt: Number.isFinite(started) && started > 0 ? started : null,
      cpuPct: used?.cpuPct ?? 0,
      memUsedBytes: used?.memUsedBytes ?? 0,
      memLimitBytes: Math.max(0, entry.HostConfig?.Memory ?? 0),
    });
  }
  return result;
}

/** Below 10 % free, a disk is nearly full until 15 % are free again, so a value at the edge does not come and go. */
export class DiskWatch {
  #since: number | null = null;
  #percent: number | null = null;

  /** What the machine Card shows about the disk when that changed (nothing: enough is free), else undefined. */
  observe(used: number, total: number, now: number): CardIssue[] | undefined {
    if (total <= 0) return undefined;
    const free = (total - used) / total;
    const low = free < (this.#since === null ? 0.1 : 0.15);
    this.#since = low ? (this.#since ?? now) : null;
    // A new text for each percent at most, as each one is a write in kitshn.
    const percent = low ? Math.floor(free * 100) : null;
    if (percent === this.#percent) return undefined;
    this.#percent = percent;
    if (this.#since === null) return [];
    // Two lines on a phone.
    const detail = `Disk nearly full: ${storageText(total - used)} of ${storageText(total)} free.`;
    return [{ kind: "machine_disk", severity: "warning", since: this.#since, detail }];
  }
}

export interface MetricsDeps {
  /** The disk of this machine got nearly full, or has room again (`DiskWatch`). */
  readonly onDisk?: (issues: readonly CardIssue[]) => void;
  readonly runner: Runner;
  /** The Compose apps of this machine: the project that serves each now (a blue/green slot), to its card. */
  readonly apps: () => ReadonlyMap<string, CardId>;
  readonly previewLimits?: (cardId: CardId) => PreviewLimitsView | null;
  /** A change of health of a card: null when it is healthy again. */
  readonly onHealth: (cardId: CardId, health: CardHealth | null) => void;
  readonly host: () => HostReading;
  readonly now?: () => number;
  readonly log?: (text: string) => void;
}

/** The metrics of this machine and of its Compose apps. */
export class Metrics {
  readonly place = new PlaceMetricsRing();
  readonly health = new HealthTracker();
  readonly #disk = new DiskWatch();
  readonly #compose = new Map<CardId, ComposeMetricsRing>();
  #lastCpu: HostReading["cpu"] | null = null;
  #cores = 0;
  #memTotalBytes = 0;
  #running = false;
  #lastSweep = 0;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: MetricsDeps) {}

  #now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Starts the tick; `0` samples nothing. */
  start(intervalMs = METRICS_INTERVAL_MS) {
    if (intervalMs <= 0) return;
    this.#lastCpu = this.deps.host().cpu;
    this.#timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop() {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  get trackedCards(): number {
    return this.#compose.size;
  }

  /** One sample. A tick that still runs makes the next one a no-op, so Docker processes never stack. */
  async tick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const now = this.#now();
      const host = this.deps.host();
      const last = this.#lastCpu;
      this.#lastCpu = host.cpu;
      const busy = last === null ? 0 : host.cpu.total - last.total - (host.cpu.idle - last.idle);
      const span = last === null ? 0 : host.cpu.total - last.total;
      this.#cores = host.cores;
      this.#memTotalBytes = host.memTotalBytes;
      this.place.push(now, {
        cpuPct: span > 0 ? Math.min(100, Math.max(0, (busy / span) * 100)) : 0,
        memUsedBytes: host.memUsedBytes,
        diskUsedBytes: host.diskUsedBytes,
        diskTotalBytes: host.diskTotalBytes,
      });
      const disk = this.#disk.observe(host.diskUsedBytes, host.diskTotalBytes, now);
      if (disk !== undefined) this.deps.onDisk?.(disk);
      const apps = this.deps.apps();
      if (apps.size > 0) {
        const containers = await readContainers(this.deps.runner, new Set(apps.keys()));
        for (const [project, list] of containers) this.#record(apps.get(project)!, list, now);
      }
      if (now - this.#lastSweep >= SWEEP_MS) this.sweep(now);
    } catch (error) {
      this.deps.log?.(`metrics tick failed: ${String(error)}`);
    } finally {
      this.#running = false;
    }
  }

  #record(cardId: CardId, containers: readonly ContainerSnapshot[], now: number) {
    let ring = this.#compose.get(cardId);
    if (ring === undefined) {
      if (this.#compose.size >= MAX_TRACKED_CARDS) this.#evictOldest();
      ring = new ComposeMetricsRing();
      this.#compose.set(cardId, ring);
    }
    const limits = containers.map((each) => each.memLimitBytes);
    ring.push(now, {
      cpuPct: containers.reduce((sum, each) => sum + each.cpuPct, 0),
      memUsedBytes: containers.reduce((sum, each) => sum + each.memUsedBytes, 0),
      // A sum is a cap only when every container has one.
      memLimitBytes:
        limits.length > 0 && limits.every((limit) => limit > 0) ? limits.reduce((a, b) => a + b, 0) : 0,
    });
    ring.latestContainers = containers;
    const change = this.health.observe(cardId, containers, now);
    if (change !== undefined) this.deps.onHealth(cardId, change);
  }

  #evictOldest() {
    let oldest: [CardId, number] | null = null;
    for (const [cardId, ring] of this.#compose) {
      const at = ring.lastAt ?? 0;
      if (oldest === null || at < oldest[1]) oldest = [cardId, at];
    }
    if (oldest !== null) this.#compose.delete(oldest[0]);
  }

  /** Drops the cards with no sample in 24 hours, then the oldest past `MAX_TRACKED_CARDS`. */
  sweep(now = this.#now()) {
    this.#lastSweep = now;
    for (const [cardId, ring] of this.#compose)
      if (now - (ring.lastAt ?? 0) > INACTIVE_MS) this.#compose.delete(cardId);
    while (this.#compose.size > MAX_TRACKED_CARDS) this.#evictOldest();
  }

  /** `compose.remove`: the samples go at once, and a problem clears. */
  remove(cardId: CardId) {
    this.#compose.delete(cardId);
    if (this.health.remove(cardId) !== undefined) this.deps.onHealth(cardId, null);
  }

  /** A deploy succeeded. */
  deployed(cardId: CardId) {
    if (this.health.deployed(cardId) !== undefined) this.deps.onHealth(cardId, null);
  }

  placeStats(windowMs: number, maxPoints: number): PlaceStatsData {
    const { intervalMs, samples } = this.place.slice(this.#now(), windowMs, maxPoints);
    return { intervalMs, cpuCores: this.#cores, memTotalBytes: this.#memTotalBytes, samples };
  }

  composeStats(cardId: CardId, windowMs: number, maxPoints: number): ComposeStatsData {
    const ring = this.#compose.get(cardId);
    const sliced = ring?.slice(this.#now(), windowMs, maxPoints) ?? {
      intervalMs: Math.max(METRICS_INTERVAL_MS, Math.ceil(windowMs / maxPoints)),
      samples: [],
    };
    return {
      intervalMs: sliced.intervalMs,
      samples: sliced.samples,
      containers: ring?.latestContainers ?? [],
      health: this.health.get(cardId),
      previewLimits: this.deps.previewLimits?.(cardId) ?? null,
    };
  }
}
