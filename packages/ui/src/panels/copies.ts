// The copies of kitshn itself (packages/edge/src/v3/kernel/copies.ts): who may have one, what is wrong with them, and
// the calls behind the section in Settings. Health reads the same state.
import { checkK105, isRecord, type CannotKeepCopies, type Graph, type MemberId } from "@kitshn/core/client";
import { probePasskeySession } from "../lib/op.ts";
import { callPluginFile, callPluginOp, pluginData } from "../lib/plugin-op.ts";
import { dayLabel } from "./history.ts";
import type { InstallationRead } from "./source.ts";

const DAY = 24 * 60 * 60_000;

export interface StoredCopy {
  readonly name: string;
  readonly at: number;
  readonly bytes: number;
  /**
   * `update`: before a new version changed the form of the data. `return`: before an older copy replaced everything. A
   * newer kitshn can name another one.
   */
  readonly reason: "daily" | "update" | "asked" | "return" | (string & {});
}

/** A machine in the dialog, and everybody who can read the files there. */
export interface MachineToChoose {
  readonly cardId: string;
  readonly name: string;
  readonly cannot: CannotKeepCopies | null;
  readonly readers: readonly {
    readonly name: string;
    readonly kind: "everybody" | "group" | "machine" | "member";
    /** Only after somebody else approves it. */
    readonly asks: boolean;
  }[];
}

/** What the viewer may do with the copies, by the rule of the Worker. Downloads, the key and the machine are for `owner`. */
export interface MayCopy {
  readonly owner: boolean;
  readonly list: boolean;
  readonly make: boolean;
}

/** `read`, `recoveryKey` and `keepOn` need an owner with a passkey, ask for it by themselves and never become a request. */
export interface CopiesSource {
  /** Looks whether the passkey is still fresh, so that the first tap can open its window at once. */
  readonly prepare: () => void;
  /** The newest first. `forDownload`: with the passkey that the download needs, so that it asks only once. */
  readonly list: (forDownload?: boolean) => Promise<readonly StoredCopy[]>;
  readonly make: () => Promise<StoredCopy>;
  /** The whole file. One that stops before its end throws. */
  readonly read: (copy: StoredCopy, onBytes: (received: number) => void) => Promise<Blob>;
  readonly recoveryKey: () => Promise<string>;
  readonly machines: () => Promise<readonly MachineToChoose[]>;
  /** null: no machine any more. */
  readonly keepOn: (cardId: string | null) => Promise<void>;
}

type Copies = InstallationRead["copies"];

/** Whether the viewer owns kitshn, by the rule of the Worker: in person, for good, and with nobody to ask. */
export function ownsKitshn(graph: Graph, viewer: MemberId, now: number): boolean {
  const owners = checkK105(graph, now);
  return owners.ok && owners.owners.includes(viewer);
}

/** `Today 3:00`, `Dec 5, 3:00`. `inside` a sentence: `today 3:00`. The day and the time each stay on one line. */
export function copyTime(at: number, now: number, inside = false): string {
  const day = dayLabel(at, now).replace(/\s/g, "\u00a0");
  const time = new Date(at)
    .toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    .replace(/\s/g, "\u00a0");
  if (day !== "Today" && day !== "Yesterday") return `${day}, ${time}`;
  return `${inside ? day.toLowerCase() : day} ${time}`;
}

/** `0.4 MB`, which stays on one line. */
export const copySize = (bytes: number) => `${Math.max(0.1, bytes / 1_000_000).toFixed(1)}\u00a0MB`;

/** What the installation lacks to keep copies, and the way to get it. */
export const MISSING = {
  storage: { what: "kitshn has no storage", fix: "Connect the storage under Infrastructure." },
  "recovery-key": { what: "kitshn has no recovery key", fix: "Run the installer again. It makes one." },
} as const;

/** How long copies may fail before Health says so. The next night often repairs it. */
const FAILING_MS = 2 * DAY;

/** Why kitshn has had no working copy for more than two days, or null. A quiet kitshn makes no new one, and is fine. */
export function copiesFailing(
  { missing, last, problem }: Copies,
  now: number,
): { readonly since: number | null; readonly text: string } | null {
  // Nobody knows how long a setting is missing. It does not come back by itself, so a kitshn without any copy says so.
  if (missing !== null)
    return last !== null && now - last.at <= FAILING_MS
      ? null
      : { since: null, text: `There is no new one, because ${MISSING[missing].what}.` };
  return problem !== null && now - problem.since > FAILING_MS
    ? { since: problem.since, text: `No new one works. ${problem.message}` }
    : null;
}

type Machine = NonNullable<Copies["machine"]>;

/** Why nobody can choose a machine now. */
export const CANNOT_KEEP: Readonly<Record<CannotKeepCopies, string>> = {
  offline: "It is offline. Turn it on first.",
  "old-program": "kitshn there is too old for this. Update it first.",
};

/** Why the newest copy is not on the machine and what helps, or null. */
export function machineProblem({ name, folder, problem }: Machine): string | null {
  const there = name ?? "The machine";
  switch (problem) {
    case null:
      return null;
    case "disk-full":
      return `The disk of ${there} is full. Make space there. kitshn tries again each hour.`;
    case "folder":
      return `${there} cannot write into its folder for the copies${folder === null ? "" : `, ${folder}`}. Check who may write there.`;
    case "download":
      return `${there} could not load the newest copy. It tries again each hour.`;
    case "removed":
      return "The machine was removed from kitshn, so it gets no copies. Choose another one.";
    case "cut-off":
      return `${there} was cut off from kitshn. Connect it again or choose another machine.`;
    case "other-computer":
      return `Another computer took the place of ${there} and gets no copies. Choose it again if it may have them.`;
    case "old-program":
      return `kitshn on ${there} is too old to keep copies. Update it.`;
    default:
      return `${there} did not take the newest copy. Restart kitshn there.`;
  }
}

/** With these no copy goes there again until an owner does something. */
const ENDED: readonly (Machine["problem"] | undefined)[] = ["removed", "cut-off", "other-computer"];

/**
 * What Health says about the machine, or null: the copies ended there, or it is online and lacks a copy that is older
 * than a day. A machine that is only offline has a line of its own.
 */
export function machineBehind(
  { machine }: Copies,
  now: number,
): { readonly name: string | null; readonly since: number | null; readonly text: string } | null {
  // An older server leaves it out.
  if (!machine) return null;
  const { online, looked, lacksSince, problem } = machine;
  // Without a problem and a look it looks at this moment.
  const behind = online && lacksSince !== null && now - lacksSince > DAY && (problem !== null || looked);
  if (!behind && !ENDED.includes(problem)) return null;
  return {
    name: machine.name,
    since: lacksSince,
    text: machineProblem({ ...machine, problem: problem ?? "" })!,
  };
}

const isMachine = (value: unknown): value is MachineToChoose =>
  isRecord(value) &&
  typeof value.cardId === "string" &&
  typeof value.name === "string" &&
  (value.cannot === null || (typeof value.cannot === "string" && value.cannot in CANNOT_KEEP)) &&
  Array.isArray(value.readers) &&
  value.readers.every((reader) => isRecord(reader) && typeof reader.name === "string");

const isCopy = (value: unknown): value is StoredCopy =>
  isRecord(value) &&
  typeof value.name === "string" &&
  typeof value.at === "number" &&
  typeof value.bytes === "number" &&
  typeof value.reason === "string";

/** The login can end between two calls. The Worker then names a route, which tells an owner nothing. */
const inWords = (error: unknown): never => {
  throw error instanceof Error && error.message.includes("retry on /op/passkey/")
    ? new Error("Your passkey login ended. Try again.")
    : error;
};
const call = (name: `copies.${string}`, input: object = {}, passkey = true) =>
  callPluginOp(name, input, null, { passkey }).then(pluginData).catch(inWords);

export const httpCopies: CopiesSource = {
  prepare: () => void probePasskeySession(),
  async list(forDownload = false) {
    const data = await call("copies.list", {}, forDownload);
    if (!isRecord(data) || !Array.isArray(data.copies) || !data.copies.every(isCopy))
      throw new Error("copies.list: bad answer");
    return data.copies;
  },
  async make() {
    const data = await call("copies.make", {}, false);
    if (!isCopy(data)) throw new Error("copies.make: bad answer");
    return data;
  },
  read: ({ name, bytes }, onBytes) => callPluginFile("copies.read", { name }, bytes, onBytes).catch(inWords),
  async recoveryKey() {
    const data = await call("copies.recovery_key");
    if (!isRecord(data) || typeof data.key !== "string") throw new Error("copies.recovery_key: bad answer");
    return data.key;
  },
  async machines() {
    const data = pluginData(await callPluginOp("copies.machines", {}));
    // A short list would hide who can read the files.
    if (!isRecord(data) || !Array.isArray(data.machines) || !data.machines.every(isMachine))
      throw new Error("copies.machines: bad answer");
    return data.machines;
  },
  async keepOn(cardId) {
    await call("copies.keep_on", { cardId });
  },
};
