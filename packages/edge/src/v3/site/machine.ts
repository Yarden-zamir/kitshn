// The data of a Site on a machine, for the `site.*` operations: each call goes to the same code over the same kind of
// database (`MachineSiteBackend` of the daemon). kitshn checked the caller before.
import type { EdgeSiteBackend } from "./submissions.ts";

/** The calls that a machine takes. SQL of a caller could hold up its daemon, and a whole copy or a file is too large. */
export const MACHINE_DATA_CALLS = ["read", "write", "getRow", "listRows", "writeRow", "uploadStats"] as const;
export type MachineData = Pick<EdgeSiteBackend, (typeof MACHINE_DATA_CALLS)[number]>;

/** kitshn also tells the pages there what became of a queued call. */
export const MACHINE_CALLS = [...MACHINE_DATA_CALLS, "hookChanged"] as const;

/** `call` sends the op `site.data` to the machine of the Site. */
export const machineSiteData = (
  call: (input: { readonly call: string; readonly args: readonly unknown[] }) => Promise<unknown>,
): MachineData =>
  Object.fromEntries(
    MACHINE_DATA_CALLS.map((name) => [name, (...args: unknown[]) => call({ call: name, args })]),
  ) as unknown as MachineData;
