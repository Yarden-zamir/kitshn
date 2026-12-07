// K-906: one CPU and memory cap for all the previews of one app together. Production is never limited: the Worker
// sends a group and limits only for a preview card, and the daemon applies them only when both come and the group is
// another card than the one that deploys.
//
// Where the machine can, the previews of a group share one cgroup, so the cap holds for the group as a whole:
// - Linux, cgroup v2, Docker on the systemd driver: the slice `kitshn-previews-<hash>.slice` with `CPUQuota`,
//   `MemoryMax` and `MemoryHigh`, and `cgroup_parent` on every service.
// - Linux, cgroup v2, Docker on the cgroupfs driver: the cgroup `/sys/fs/cgroup/kitshn-previews-<hash>` with
//   `cpu.max` and `memory.max`, and `cgroup_parent` on every service.
// Elsewhere (macOS, Windows, or a daemon that may not write the cgroup), each preview gets an even share of the cap
// in `deploy.resources.limits` (`compose-divided`), and the deploy and `compose.stats` say so.
import type { CardId, PreviewLimitMode, PreviewLimitsView } from "@kitshn/core/client";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "./run.ts";

/** The cap of a group, as the Worker normalizes it from `previews.limits`. */
export interface PreviewLimits {
  readonly cpus?: number;
  readonly memoryBytes?: number;
}

/** What a preview deploy applied, which its app record keeps. */
export interface PreviewPlan {
  readonly group: CardId;
  readonly limits: PreviewLimits;
  readonly mode: PreviewLimitMode;
  /** The cgroup parent of every service in a cgroup mode. */
  readonly cgroupParent: string | null;
  /** What this preview gets: the whole cap in a cgroup mode, its share in `compose-divided`. */
  readonly effective: PreviewLimits;
  readonly warning: string | null;
}

/** `compose-divided` never gives a preview less than this. */
export const MIN_SHARE_CPUS = 0.1;
export const MIN_SHARE_BYTES = 32 * 1024 * 1024;
const CPU_PERIOD_US = 100_000;

/** The name of the cgroup of a group: short, fixed in length, and with no character of a card id. */
export const groupCgroupName = (group: CardId) =>
  `kitshn-previews-${createHash("sha256").update(group).digest("hex").slice(0, 12)}`;

/** Whether a deploy is a capped preview: both fields came, and the group is another card. */
export function previewCap(
  cardId: CardId,
  previewGroup: CardId | undefined,
  previewLimits: PreviewLimits | undefined,
): { readonly group: CardId; readonly limits: PreviewLimits } | null {
  if (previewGroup === undefined || previewLimits === undefined || previewGroup === cardId) return null;
  if (previewLimits.cpus === undefined && previewLimits.memoryBytes === undefined) return null;
  return { group: previewGroup, limits: previewLimits };
}

export interface CgroupDeps {
  readonly runner: Runner;
  readonly platform?: NodeJS.Platform;
  /** The cgroup v2 mount; tests point it at a temporary folder. */
  readonly cgroupRoot?: string;
}

const MIB = 1024 * 1024;
const describe = (limits: PreviewLimits) =>
  [
    limits.cpus === undefined ? null : `${limits.cpus} CPUs`,
    limits.memoryBytes === undefined ? null : `${Math.round(limits.memoryBytes / MIB)} MiB`,
  ]
    .filter((part) => part !== null)
    .join(" and ");

/** An even share of the cap for one of `count` previews, never under the floors. */
export function dividedShare(limits: PreviewLimits, count: number): PreviewLimits {
  const n = Math.max(1, count);
  return {
    ...(limits.cpus === undefined
      ? {}
      : { cpus: Math.max(MIN_SHARE_CPUS, Math.floor((limits.cpus / n) * 100) / 100) }),
    ...(limits.memoryBytes === undefined
      ? {}
      : { memoryBytes: Math.max(MIN_SHARE_BYTES, Math.floor(limits.memoryBytes / n)) }),
  };
}

function divided(group: CardId, limits: PreviewLimits, count: number, why: string): PreviewPlan {
  const effective = dividedShare(limits, count);
  return {
    group,
    limits,
    mode: "compose-divided",
    cgroupParent: null,
    effective,
    warning: `${why}, so the previews of ${group} do not share one cap. Each of the ${Math.max(1, count)} running previews gets an even share: ${describe(effective)}.`,
  };
}

/**
 * Prepares the cgroup of a group before a preview deploys, or falls back to an even share. `count` is the number of
 * running previews of the group with this one. Known limit: in `compose-divided` mode, the previews that already run
 * keep the share of their own deploy until they deploy again.
 */
export async function preparePreviewGroup(
  deps: CgroupDeps,
  group: CardId,
  limits: PreviewLimits,
  count: number,
): Promise<PreviewPlan> {
  const platform = deps.platform ?? process.platform;
  const root = deps.cgroupRoot ?? "/sys/fs/cgroup";
  if (platform !== "linux") return divided(group, limits, count, `This ${platform} machine has no cgroup v2`);
  if (!existsSync(join(root, "cgroup.controllers")))
    return divided(group, limits, count, "This machine has no cgroup v2");
  const name = groupCgroupName(group);
  const driver = await deps.runner.run(["docker", "info", "--format", "{{.CgroupDriver}}"]);
  if (driver.code === 0 && driver.stdout.trim() === "systemd") {
    const slice = `${name}.slice`;
    // Both dimensions every time: the slice is persistent, so a dimension that left `previews.limits` must reset.
    const properties = [
      limits.cpus === undefined ? "CPUQuota=" : `CPUQuota=${Math.round(limits.cpus * 100)}%`,
      ...(limits.memoryBytes === undefined
        ? ["MemoryMax=infinity", "MemoryHigh=infinity"]
        : [`MemoryMax=${limits.memoryBytes}`, `MemoryHigh=${Math.floor(limits.memoryBytes * 0.9)}`]),
    ];
    const set = await deps.runner.run(["systemctl", "set-property", slice, ...properties]);
    if (set.code !== 0)
      return divided(group, limits, count, `systemctl cannot set the slice ${slice} (${set.stderr.trim()})`);
    return { group, limits, mode: "systemd", cgroupParent: slice, effective: limits, warning: null };
  }
  try {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    // Both files every time, as for the slice: `max` lifts a dimension that left `previews.limits`. A file that is not
    // there (its controller is off in the group) holds no cap to lift.
    const cap = (file: string, value: string | undefined) => {
      const path = join(folder, file);
      if (value !== undefined) writeFileSync(path, value);
      else if (existsSync(path)) writeFileSync(path, "max");
    };
    cap(
      "cpu.max",
      limits.cpus === undefined ? undefined : `${Math.round(limits.cpus * CPU_PERIOD_US)} ${CPU_PERIOD_US}`,
    );
    cap("memory.max", limits.memoryBytes === undefined ? undefined : String(limits.memoryBytes));
    return { group, limits, mode: "cgroupfs", cgroupParent: `/${name}`, effective: limits, warning: null };
  } catch (error) {
    return divided(group, limits, count, `The daemon cannot write the cgroup ${name} (${String(error)})`);
  }
}

/** The last preview of a group went: its cgroup goes too. Errors only log, so a remove never fails on them. */
export async function releasePreviewGroup(
  deps: CgroupDeps,
  plan: Pick<PreviewPlan, "group" | "mode">,
  log: (text: string) => void,
): Promise<void> {
  const name = groupCgroupName(plan.group);
  if (plan.mode === "systemd") {
    const reverted = await deps.runner.run(["systemctl", "revert", `${name}.slice`]);
    if (reverted.code !== 0)
      log(`kitshn could not remove the slice ${name}.slice: ${reverted.stderr.trim()}`);
  } else if (plan.mode === "cgroupfs") {
    try {
      rmdirSync(join(deps.cgroupRoot ?? "/sys/fs/cgroup", name));
    } catch (error) {
      log(`kitshn could not remove the cgroup ${name}: ${String(error)}`);
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The Compose settings with the plan on every service: `cgroup_parent` in a cgroup mode, or the share of the preview
 * split across its services in `deploy.resources.limits` (never under the floors). Pure.
 */
export function withPreviewLimits(config: unknown, plan: PreviewPlan): unknown {
  if (!isRecord(config) || !isRecord(config["services"])) return config;
  const services = Object.entries(config["services"]);
  const perService = dividedShare(plan.effective, services.length);
  return {
    ...config,
    services: Object.fromEntries(
      services.map(([name, service]) => {
        if (!isRecord(service)) return [name, service];
        if (plan.cgroupParent !== null) return [name, { ...service, cgroup_parent: plan.cgroupParent }];
        const deploy = isRecord(service["deploy"]) ? service["deploy"] : {};
        const resources = isRecord(deploy["resources"]) ? deploy["resources"] : {};
        const limits = {
          ...(isRecord(resources["limits"]) ? resources["limits"] : {}),
          ...(perService.cpus === undefined ? {} : { cpus: perService.cpus }),
          ...(perService.memoryBytes === undefined ? {} : { memory: perService.memoryBytes }),
        };
        return [name, { ...service, deploy: { ...deploy, resources: { ...resources, limits } } }];
      }),
    ),
  };
}

/** The cap of a preview as `compose.stats` shows it. */
export const previewLimitsView = (plan: PreviewPlan): PreviewLimitsView => ({
  group: plan.group,
  cpus: plan.limits.cpus ?? null,
  memoryBytes: plan.limits.memoryBytes ?? null,
  mode: plan.mode,
  effective: { cpus: plan.effective.cpus ?? null, memoryBytes: plan.effective.memoryBytes ?? null },
  warning: plan.warning,
});
