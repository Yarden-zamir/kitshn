// The copies of kitshn that one machine also keeps: what the Worker (kernel/machine-copies.ts) and the daemon
// (copies.ts) have to agree on.

/** `GET` lists the copies for the chosen machine, and `/<name>` below it is one of them. */
export const COPIES_PATH = "/connect/copies";
/** With the refusal of a login that gets no copies. Another 403, such as one of Access, says nothing about the choice. */
export const NO_COPIES_HEADER = "x-kitshn-no-copies";
/** The name of a copy starts with the time when kitshn made it, so names sort by time. */
export const COPY_NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-z]{1,20}\.json$/;
/** So many of the newest copies a machine keeps, and one of each of so many days. */
const KEPT = 14;
/**
 * Which copies a machine keeps, the newest first: the newest 14, and the newest one of each of the last 14 days that have
 * one. So copies that somebody makes by hand never push out a day. At most 27, because the newest copy counts for both.
 */
export function copiesToKeep<C extends { readonly name: string }>(copies: readonly C[]): C[] {
  const days = new Set<string>();
  return copies
    .toSorted((a, b) => (a.name < b.name ? 1 : -1))
    .filter(({ name }, newer) => {
      // The time in a name is UTC.
      const day = name.slice(0, "2026-12-30".length);
      const newestOfDay = !days.has(day);
      days.add(day);
      return newer < KEPT || (newestOfDay && days.size <= KEPT);
    });
}
/** The ID that an installation makes for itself once. It names the folder on the machine. */
export const INSTALLATION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** What the Worker answers the chosen machine: the newest copies first. */
export interface CopiesForMachine {
  readonly installation: string;
  readonly copies: readonly { readonly name: string; readonly bytes: number; readonly sha256: string }[];
}

/**
 * Why the newest copy is not on the machine. `disk-full`, `folder` (the daemon cannot write there) and `download` come
 * from the machine. The others are what kitshn knows itself. A newer machine can name another one.
 */
export type CopiesProblem =
  | "disk-full"
  | "folder"
  | "download"
  | "removed"
  | "cut-off"
  | "other-computer"
  | "old-program"
  | (string & {});

/** Why nobody can choose this machine now. */
export type CannotKeepCopies = "offline" | "old-program";
