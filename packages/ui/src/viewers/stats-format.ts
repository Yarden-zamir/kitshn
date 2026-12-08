// The text of metric values, shared by the stats views.
import type { DeployMarker, StatsWindow } from "@kitshn/core/client";
import { STATS_WINDOWS } from "@kitshn/core/client";
import type { SegmentedOption } from "../primitives/Segmented.tsx";
import { clock, type SparkMarker } from "./Sparkline.tsx";

const MIB = 1024 * 1024;

export const bytesText = (bytes: number) =>
  bytes >= 1024 * MIB ? `${(bytes / (1024 * MIB)).toFixed(1)} GiB` : `${Math.round(bytes / MIB)} MiB`;
/** `1 CPU`, `1.5 CPUs`. */
export const cpusText = (cpus: number) => `${cpus} ${cpus === 1 ? "CPU" : "CPUs"}`;
export const pctText = (value: number) => `${value.toFixed(value < 10 ? 1 : 0)}%`;

export const WINDOW_OPTIONS: readonly SegmentedOption<StatsWindow>[] = (
  Object.keys(STATS_WINDOWS) as StatsWindow[]
).map((value) => {
  const hours = STATS_WINDOWS[value] / 3_600_000;
  return { value, label: value, ariaLabel: `Last ${hours} ${hours === 1 ? "hour" : "hours"}` };
});

/** The deploys of a window as chart markers. */
export const deployMarkers = (deploys: readonly DeployMarker[]): SparkMarker[] =>
  deploys.map((deploy) => ({ at: deploy.at, label: `Deploy ${deploy.state} at ${clock(deploy.at)}` }));

/** The x axis of a window that ends at the last sample, or now. */
export function windowSpan(window: StatsWindow, samples: readonly { readonly at: number }[]) {
  const to = samples.at(-1)?.at ?? Date.now();
  return { from: to - STATS_WINDOWS[window], to };
}
