// The copies of kitshn itself (packages/edge/src/v3/kernel/copies.ts): who may have one, what is wrong with them, and
// the calls behind the section in Settings. Health reads the same state.
import { checkK105, isRecord, type Graph, type MemberId } from "@kitshn/core/client";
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

/** Each call needs a passkey, asks for it by itself and never becomes a request. */
export interface CopiesSource {
  /** Looks whether the passkey is still fresh, so that the first tap can open its window at once. */
  readonly prepare: () => void;
  /** The newest first. */
  readonly list: () => Promise<readonly StoredCopy[]>;
  readonly make: () => Promise<StoredCopy>;
  /** The whole file. One that stops before its end throws. */
  readonly read: (copy: StoredCopy, onBytes: (received: number) => void) => Promise<Blob>;
  readonly recoveryKey: () => Promise<string>;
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
const call = (name: `copies.${string}`) =>
  callPluginOp(name, {}, null, { passkey: true }).then(pluginData).catch(inWords);

export const httpCopies: CopiesSource = {
  prepare: () => void probePasskeySession(),
  async list() {
    const data = await call("copies.list");
    if (!isRecord(data) || !Array.isArray(data.copies) || !data.copies.every(isCopy))
      throw new Error("copies.list: bad answer");
    return data.copies;
  },
  async make() {
    const data = await call("copies.make");
    if (!isCopy(data)) throw new Error("copies.make: bad answer");
    return data;
  },
  read: ({ name, bytes }, onBytes) => callPluginFile("copies.read", { name }, bytes, onBytes).catch(inWords),
  async recoveryKey() {
    const data = await call("copies.recovery_key");
    if (!isRecord(data) || typeof data.key !== "string") throw new Error("copies.recovery_key: bad answer");
    return data.key;
  },
};
