// `kitshn stats`: the CPU, memory and disk of a machine or a Compose app (`place.stats`, `compose.stats`).
import {
  STATS_WINDOW_NAMES,
  memoryText,
  storageText,
  type ComposeSample,
  type PlaceSample,
  type StatsOpOutput,
  type StatsWindow,
} from "@kitshn/core/client";
import { EXIT, nameWithId, usage } from "./common.ts";
import { readApproved, type Remote } from "./remote.ts";

const BARS = "▁▂▃▄▅▆▇█";

/** A row of block characters, one per sample, scaled to `max` (or to the highest sample). */
export function sparkline(values: readonly number[], max = Math.max(0, ...values)): string {
  if (values.length === 0) return "(no samples yet)";
  return values
    .map(
      (value) =>
        BARS[max <= 0 ? 0 : Math.min(BARS.length - 1, Math.round((value / max) * (BARS.length - 1)))],
    )
    .join("");
}

const pct = (value: number) => `${value.toFixed(1)}%`;
const peak = (values: readonly number[]) => Math.max(0, ...values);
const minutes = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000}h` : `${Math.round(ms / 60_000)}m`);

export function windowOf(value: string | undefined): StatsWindow {
  if (value === undefined) return "6h";
  return (STATS_WINDOW_NAMES as readonly string[]).includes(value)
    ? (value as StatsWindow)
    : usage(`--window takes ${STATS_WINDOW_NAMES.join(", ")}, not ${value}.`);
}

/** The lines that a person reads. */
export function statsLines(
  data: StatsOpOutput<"place.stats"> | StatsOpOutput<"compose.stats">,
  kind: "place" | "compose",
  name?: string,
): string[] {
  const lines = [
    `${nameWithId(name, data.cardId)}, last ${data.window} (one point per ${minutes(data.intervalMs)})`,
  ];
  const deploys = data.deploys.map((deploy) => `${new Date(deploy.at).toISOString()} ${deploy.state}`);
  if (kind === "place") {
    const place = data as StatsOpOutput<"place.stats">;
    const samples: readonly PlaceSample[] = place.samples;
    const cpu = samples.map((sample) => sample.cpuPct);
    const mem = samples.map((sample) => sample.memUsedBytes);
    const last = samples.at(-1);
    lines.push(
      `CPU     ${sparkline(cpu, 100)}  peak ${pct(peak(cpu))} of ${place.cpuCores} cores`,
      `Memory  ${sparkline(mem, place.memTotalBytes)}  peak ${memoryText(peak(mem))} of ${memoryText(place.memTotalBytes)}`,
      `Disk    ${last === undefined ? "unknown" : `${storageText(last.diskUsedBytes)} of ${storageText(last.diskTotalBytes)}`}`,
    );
  } else {
    const app = data as StatsOpOutput<"compose.stats">;
    const samples: readonly ComposeSample[] = app.samples;
    const cpu = samples.map((sample) => sample.cpuPct);
    const mem = samples.map((sample) => sample.memUsedBytes);
    const cap = app.previewLimits?.effective.memoryBytes ?? samples.at(-1)?.memLimitBytes ?? 0;
    lines.push(
      `CPU     ${sparkline(cpu)}  peak ${pct(peak(cpu))} (100% is one core)`,
      `Memory  ${sparkline(mem, cap > 0 ? cap : undefined)}  peak ${memoryText(peak(mem))}${cap > 0 ? ` of ${memoryText(cap)}` : ""}`,
      `Health  ${app.health === null ? "healthy" : `${app.health.state}${app.health.service === null ? "" : ` (${app.health.service})`} since ${new Date(app.health.since).toISOString()}`}`,
    );
    if (app.previewLimits !== null) {
      const limits = app.previewLimits;
      const caps = [
        limits.cpus === null ? null : `${limits.cpus} ${limits.cpus === 1 ? "CPU" : "CPUs"}`,
        limits.memoryBytes === null ? null : memoryText(limits.memoryBytes),
      ].filter((part) => part !== null);
      lines.push(`Preview limit  ${caps.join(" and ")} for all previews of ${limits.group} (${limits.mode})`);
      if (limits.warning !== null) lines.push(`Warning  ${limits.warning}`);
    }
    for (const container of app.containers)
      lines.push(
        `  ${container.name}  ${container.state}${container.health === null ? "" : `/${container.health}`}  restarts ${container.restarts}${container.oomKilled ? "  OOM killed" : ""}`,
      );
  }
  lines.push(`Deploys ${deploys.length === 0 ? "none" : deploys.join(", ")}`);
  return lines;
}

export async function stats(
  remote: Remote,
  target: { readonly cardId: string; readonly kind: "place" | "compose"; readonly name?: string },
  window: StatsWindow,
  json: boolean,
): Promise<number> {
  const op = target.kind === "place" ? "place.stats" : "compose.stats";
  const { io } = remote;
  const data = (await readApproved(remote, op, { cardId: target.cardId, window })) as
    StatsOpOutput<"place.stats"> | StatsOpOutput<"compose.stats">;
  if (json) io.out(JSON.stringify(data));
  else for (const line of statsLines(data, target.kind, target.name)) io.out(line);
  return EXIT.ok;
}
