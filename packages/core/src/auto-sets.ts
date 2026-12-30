// The automated Member sets (docs/v3/architecture.md section 2.1): sets whose members the kernel or the `place`
// plugin keeps, so an owner groups and wires machines, people and repos with no label system of its own. Pure.
import type { ManagedBy, MemberId } from "./model.ts";

export interface AutoSet {
  readonly id: MemberId;
  readonly name: string;
  readonly managedBy: ManagedBy;
}

const autoSet = (id: string, name: string, plugin: string, key: string): AutoSet => ({
  id: id as MemberId,
  name,
  managedBy: { plugin, key },
});

/**
 * A `place` set holds what each daemon reports about its own machine, so it proves nothing about who may reach what:
 * it picks machines for `runOn`, and never holds a Wire, approves one, or sits in another set (`wire.set`, `member.set`).
 * The kernel sets (`all:*`) come from the verifier of each leaf, so a Wire may name them.
 */
export const isSelfReportedSet = (
  member: { readonly kind: string; readonly managedBy?: ManagedBy } | undefined,
) => member?.kind === "set" && member.managedBy?.plugin === "place";

/** Why a `place` set takes no Wire, for every refusal. */
export const SELF_REPORTED_SET_MESSAGE =
  "is a set that each daemon reports about its own machine, for runOn only: it holds no Wire, approves none and sits in no set";

/** The kernel keeps these from the leaves of one verifier each, with SQLite triggers. */
export const KERNEL_SETS = {
  people: autoSet("all:people", "People", "kernel", "people"),
  machines: autoSet("all:machines", "Machines", "kernel", "machines"),
  repos: autoSet("all:repos", "Repos", "kernel", "repos"),
  /**
   * Every login that somebody made a Member: people, agents, machines and repositories. A guest holds only what somebody
   * shared with them, and a connected app what its person chose, so neither is in it.
   */
  members: autoSet("all:members", "All Members", "kernel", "members"),
  /**
   * Always empty, so a Wire to it gives nothing by the ordinary rule. Only a Site on Cloudflare reads such a Wire, for
   * a login that Access proved (`signedInLevel`).
   */
  signedIn: autoSet("all:signed-in", "Anyone who signs in", "kernel", "signed-in"),
} as const;

/** The `place` plugin keeps these from what each daemon reports when it connects (`placeSetsOf`). */
export const PLACE_SETS = {
  "os-macos": autoSet("place:os-macos", "macOS", "place", "os-macos"),
  "os-linux": autoSet("place:os-linux", "Linux", "place", "os-linux"),
  "os-windows": autoSet("place:os-windows", "Windows", "place", "os-windows"),
  "arch-arm64": autoSet("place:arch-arm64", "arm64", "place", "arch-arm64"),
  "arch-x86_64": autoSet("place:arch-x86_64", "x86_64", "place", "arch-x86_64"),
  docker: autoSet("place:docker", "Docker", "place", "docker"),
  gpu: autoSet("place:gpu", "GPU", "place", "gpu"),
} as const;
export type PlaceSetKey = keyof typeof PLACE_SETS;

export const AUTO_SETS: readonly AutoSet[] = [...Object.values(KERNEL_SETS), ...Object.values(PLACE_SETS)];

/**
 * K-610: the Member set that holds the machines that an owner offers to the apps of repos. A first deploy lands only on
 * a machine of it. It is an ordinary set that an owner edits, and every kitshn starts with it.
 */
export const DEPLOY_SET_ID = "label:deploy" as MemberId;
export const DEPLOY_SET_NAME = "Deploy machines";

/** What a daemon reports that the `place` sets follow. `docker` and `gpu` are unknown until a daemon reports them. */
export interface PlaceFacts {
  /** The daemon `os` status: the platform and the arch, such as `darwin arm64` or `linux x64`. */
  readonly os: string;
  readonly docker?: boolean;
  readonly gpu?: boolean;
}

/**
 * The `place` sets that a report puts the machine in (`in`) and takes it out of (`out`). A set whose fact the report
 * does not know is in neither, so it keeps its members.
 */
export function placeSetsOf(facts: PlaceFacts): { readonly in: PlaceSetKey[]; readonly out: PlaceSetKey[] } {
  const [platform = "", arch = ""] = facts.os.trim().toLowerCase().split(/\s+/);
  const os: PlaceSetKey | null =
    platform === "darwin"
      ? "os-macos"
      : platform === "linux"
        ? "os-linux"
        : platform === "win32"
          ? "os-windows"
          : null;
  const cpu: PlaceSetKey | null =
    arch === "arm64" ? "arch-arm64" : arch === "x64" || arch === "x86_64" ? "arch-x86_64" : null;
  const known = new Map<PlaceSetKey, boolean>();
  if (os !== null)
    for (const key of ["os-macos", "os-linux", "os-windows"] as const) known.set(key, key === os);
  if (cpu !== null) for (const key of ["arch-arm64", "arch-x86_64"] as const) known.set(key, key === cpu);
  if (facts.docker !== undefined) known.set("docker", facts.docker);
  if (facts.gpu !== undefined) known.set("gpu", facts.gpu);
  const entries = [...known];
  return {
    in: entries.filter(([, member]) => member).map(([key]) => key),
    out: entries.filter(([, member]) => !member).map(([key]) => key),
  };
}
