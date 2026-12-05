import type { MachineStatus } from "../shared/machine.ts";

/** K-524: the systems that a machine card shows an icon for. */
const MACHINE_OS = ["macos", "linux", "windows"] as const;
type MachineOs = (typeof MACHINE_OS)[number];

/**
 * K-524: the system of a daemon status `os` ("darwin 25.6.0", from Node `os.platform()` and `os.release()`), or
 * null for a system that has no icon.
 */
export function machineOs(os: string): MachineOs | null {
  const platform = os.trim().split(" ")[0]?.toLowerCase();
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return null;
}

/** K-635: the labels that kitshn derives from a daemon report. None of them is `deploy`, which stays the owner's consent. */
export const FACT_LABELS = ["os:linux", "os:darwin", "os:windows", "arch:x64", "arch:arm64", "unix"] as const;
export type FactLabel = (typeof FACT_LABELS)[number];

/** K-635: one fact label and the part of the report that it comes from. */
export interface MachineFact {
  readonly label: FactLabel;
  readonly from: string;
}

const OS_FACTS: Record<MachineOs, ReadonlyArray<FactLabel>> = {
  linux: ["os:linux", "unix"],
  macos: ["os:darwin", "unix"],
  windows: ["os:windows"],
};

/** K-635: the fact labels of a daemon report; none before the first report. */
export function machineFacts(report: Pick<MachineStatus, "os" | "arch"> | null): Array<MachineFact> {
  if (report === null) return [];
  const os = machineOs(report.os);
  const arch: FactLabel | null =
    report.arch === "x64" ? "arch:x64" : report.arch === "arm64" ? "arch:arm64" : null;
  return [
    ...(os === null ? [] : OS_FACTS[os].map((label) => ({ label, from: `os ${report.os}` }))),
    ...(arch === null ? [] : [{ label: arch, from: `arch ${report.arch}` }]),
  ];
}

/** K-610, K-812: a Compose app runs only on a machine that the owner labels `deploy` and that has every `runsOn` label. */
export const deployLabels = (runsOn: ReadonlyArray<string>): Array<string> => ["deploy", ...runsOn];
