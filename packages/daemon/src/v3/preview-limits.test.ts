import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIN_SHARE_BYTES,
  dividedShare,
  groupCgroupName,
  preparePreviewGroup,
  previewCap,
  releasePreviewGroup,
  withPreviewLimits,
} from "./preview-limits.ts";
import { C, fakeRunner, tempFolder } from "./testkit.ts";

const MIB = 1024 * 1024;
const config = { services: { web: { image: "nginx" }, worker: { image: "busybox" } } };

describe("preview limits (K-906)", () => {
  it("never caps production: both fields must come and name another card", () => {
    expect(previewCap(C("app"), C("app"), { cpus: 1 })).toBeNull();
    expect(previewCap(C("app-pr-1"), undefined, { cpus: 1 })).toBeNull();
    expect(previewCap(C("app-pr-1"), C("app"), undefined)).toBeNull();
    expect(previewCap(C("app-pr-1"), C("app"), { cpus: 1 })).toEqual({ group: "app", limits: { cpus: 1 } });
  });

  it("puts every service of a preview in the systemd slice of its group", async () => {
    const { runner, commands } = fakeRunner((command) =>
      command.startsWith("docker info") ? { stdout: "systemd\n" } : undefined,
    );
    const root = tempFolder();
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory");
    const plan = await preparePreviewGroup(
      { runner, platform: "linux", cgroupRoot: root },
      C("app"),
      { cpus: 1.5, memoryBytes: 512 * MIB },
      2,
    );
    const slice = `${groupCgroupName(C("app"))}.slice`;
    expect(plan).toMatchObject({ mode: "systemd", cgroupParent: slice, warning: null });
    expect(commands()).toContain(
      `systemctl set-property ${slice} CPUQuota=150% MemoryMax=${512 * MIB} MemoryHigh=${Math.floor(512 * MIB * 0.9)}`,
    );
    expect(withPreviewLimits(config, plan)).toEqual({
      services: {
        web: { image: "nginx", cgroup_parent: slice },
        worker: { image: "busybox", cgroup_parent: slice },
      },
    });
    await releasePreviewGroup({ runner }, plan, () => {});
    expect(commands()).toContain(`systemctl revert ${slice}`);
  });

  it("writes cpu.max and memory.max of the cgroup on the cgroupfs driver, and removes it with the last preview", async () => {
    const { runner } = fakeRunner(() => ({ stdout: "cgroupfs\n" }));
    const root = tempFolder();
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory");
    const deps = { runner, platform: "linux" as const, cgroupRoot: root };
    const plan = await preparePreviewGroup(deps, C("app"), { cpus: 0.5, memoryBytes: 256 * MIB }, 1);
    const folder = join(root, groupCgroupName(C("app")));
    expect(plan).toMatchObject({ mode: "cgroupfs", cgroupParent: `/${groupCgroupName(C("app"))}` });
    expect(readFileSync(join(folder, "cpu.max"), "utf8")).toBe("50000 100000");
    expect(readFileSync(join(folder, "memory.max"), "utf8")).toBe(String(256 * MIB));
    // The kernel lets rmdir take a cgroup with its control files; a plain folder needs them gone first.
    for (const file of ["cpu.max", "memory.max"]) rmSync(join(folder, file));
    await releasePreviewGroup(deps, plan, () => {});
    expect(existsSync(folder)).toBe(false);
  });

  it("resets a cap that left previews.limits on the persistent slice", async () => {
    const { runner, commands } = fakeRunner((command) =>
      command.startsWith("docker info") ? { stdout: "systemd\n" } : undefined,
    );
    const root = tempFolder();
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory");
    const deps = { runner, platform: "linux" as const, cgroupRoot: root };
    const slice = `${groupCgroupName(C("app"))}.slice`;
    await preparePreviewGroup(deps, C("app"), { memoryBytes: 256 * MIB }, 1);
    expect(commands()).toContain(
      `systemctl set-property ${slice} CPUQuota= MemoryMax=${256 * MIB} MemoryHigh=${Math.floor(256 * MIB * 0.9)}`,
    );
    await preparePreviewGroup(deps, C("app"), { cpus: 1 }, 1);
    expect(commands()).toContain(
      `systemctl set-property ${slice} CPUQuota=100% MemoryMax=infinity MemoryHigh=infinity`,
    );
  });

  it("lifts a cap that left previews.limits in the cgroupfs group", async () => {
    const { runner } = fakeRunner(() => ({ stdout: "cgroupfs\n" }));
    const root = tempFolder();
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory");
    const deps = { runner, platform: "linux" as const, cgroupRoot: root };
    const folder = join(root, groupCgroupName(C("app")));
    await preparePreviewGroup(deps, C("app"), { cpus: 0.5, memoryBytes: 256 * MIB }, 1);
    await preparePreviewGroup(deps, C("app"), { cpus: 0.5 }, 1);
    expect(readFileSync(join(folder, "cpu.max"), "utf8")).toBe("50000 100000");
    expect(readFileSync(join(folder, "memory.max"), "utf8")).toBe("max");
    await preparePreviewGroup(deps, C("app"), { memoryBytes: 128 * MIB }, 1);
    expect(readFileSync(join(folder, "cpu.max"), "utf8")).toBe("max");
    expect(readFileSync(join(folder, "memory.max"), "utf8")).toBe(String(128 * MIB));
  });

  it("leaves a control file out when its controller is off in the group", async () => {
    const { runner } = fakeRunner(() => ({ stdout: "cgroupfs\n" }));
    const root = tempFolder();
    writeFileSync(join(root, "cgroup.controllers"), "memory");
    const plan = await preparePreviewGroup(
      { runner, platform: "linux", cgroupRoot: root },
      C("app"),
      { memoryBytes: 64 * MIB },
      1,
    );
    expect(plan.mode).toBe("cgroupfs");
    expect(existsSync(join(root, groupCgroupName(C("app")), "cpu.max"))).toBe(false);
  });

  it("divides the cap across the running previews where no cgroup is writable, and says so", async () => {
    const { runner, commands } = fakeRunner();
    const plan = await preparePreviewGroup(
      { runner, platform: "darwin" },
      C("app"),
      { cpus: 2, memoryBytes: 1024 * MIB },
      4,
    );
    expect(commands()).toEqual([]);
    expect(plan).toMatchObject({ mode: "compose-divided", effective: { cpus: 0.5, memoryBytes: 256 * MIB } });
    expect(plan.warning).toContain("even share");
    const limited = withPreviewLimits(config, plan) as { services: Record<string, { deploy: unknown }> };
    expect(limited.services["web"]!.deploy).toEqual({
      resources: { limits: { cpus: 0.25, memory: 128 * MIB } },
    });
  });

  it("never gives a share under 0.1 CPU and 32 MiB", () => {
    expect(dividedShare({ cpus: 0.2, memoryBytes: 64 * MIB }, 10)).toEqual({
      cpus: 0.1,
      memoryBytes: MIN_SHARE_BYTES,
    });
  });

  it("falls back to an even share when systemctl refuses the slice", async () => {
    const { runner } = fakeRunner((command) =>
      command.startsWith("docker info")
        ? { stdout: "systemd" }
        : command.startsWith("systemctl")
          ? { code: 1, stderr: "Access denied" }
          : undefined,
    );
    const root = tempFolder();
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "cgroup.controllers"), "");
    const plan = await preparePreviewGroup(
      { runner, platform: "linux", cgroupRoot: root },
      C("app"),
      { cpus: 1 },
      1,
    );
    expect(plan.mode).toBe("compose-divided");
    expect(plan.warning).toContain("Access denied");
  });
});
