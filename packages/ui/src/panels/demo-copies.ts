// The copies of `?demo=1`. `&copies=<state>` shows one of `COPY_STATES`, such as `/?demo=1&copies=failed`.
import type { CopiesSource, MachineToChoose, StoredCopy } from "./copies.ts";
import { REFUSED_INSTALLATION, type InstallationRead } from "./source.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
type Copies = InstallationRead["copies"];

export const COPY_STATES = [
  "normal",
  "fresh",
  "key-unseen",
  "failed",
  "update-failed",
  "no-storage",
  "no-key",
  "unknown-entry",
  "passkey-declined",
  "passkey-timeout",
  "download-stops",
  "many",
  "slow",
  "not-now",
  "machine",
  "machine-offline",
  "machine-behind",
  "machine-other",
  "no-machines",
] as const;
export type CopyState = (typeof COPY_STATES)[number];

const stateOf = (): CopyState => {
  const asked = new URLSearchParams(window.location.search).get("copies");
  return COPY_STATES.find((state) => state === asked) ?? "normal";
};

/** The machines of the demo that the dialog lists. */
const MACHINES: readonly MachineToChoose[] = [
  {
    cardId: "studio",
    name: "studio",
    cannot: null,
    readers: [
      { name: "Dana", kind: "member", asks: false },
      { name: "family", kind: "group", asks: false },
      { name: "claude-laptop", kind: "member", asks: true },
    ],
  },
  { cardId: "attic", name: "attic", cannot: null, readers: [{ name: "Dana", kind: "member", asks: false }] },
  { cardId: "vps", name: "vps", cannot: "old-program", readers: [] },
  { cardId: "pi", name: "pi", cannot: "offline", readers: [] },
];
const FOLDER = "~/Library/Application Support/kitshn-copies/5f0c2a4e-8d1b-4c7a-9e21-3b6f7d90c1aa";

const SLOW_MS = 6_000;

export function demoCopies(wait: () => Promise<unknown>, state: CopyState = stateOf()) {
  const now = Date.now();
  /** The last night at 03:00, or an earlier one. */
  const night = (back: number) => {
    const at = new Date(now - back * DAY);
    if (at.getHours() < 3) at.setDate(at.getDate() - 1);
    return at.setHours(3, 0, 0, 0);
  };
  const copy = (at: number, reason: StoredCopy["reason"] = "daily"): StoredCopy => ({
    name: `${new Date(at).toISOString().replace(/[:.]/g, "-")}-${reason}.json`,
    at,
    bytes: 412_000 - Math.round((now - at) / HOUR) * 120,
    reason,
  });
  const failing = state === "failed" || state === "update-failed";
  let copies: StoredCopy[] =
    state === "fresh" || state === "no-storage" || state === "no-key"
      ? []
      : [
          ...Array.from({ length: state === "many" ? 30 : 3 }, (_, day) =>
            copy(night(day + (failing ? 4 : 0))),
          ),
          copy(night(1) - 9 * HOUR, "update"),
          copy(night(2) - 6 * HOUR, "asked"),
          ...(state === "many" ? [copy(night(1) - 6 * HOUR, "return")] : []),
        ]
          .filter(({ at }) => !failing || at <= night(4))
          .toSorted((a, b) => b.at - a.at);
  let keySeen = !["fresh", "key-unseen", "no-storage", "no-key"].includes(state);
  let problem: Copies["problem"] = !failing
    ? null
    : {
        at: night(0),
        since: night(3),
        beforeUpdate: state === "update-failed",
        message: state === "failed" ? "The storage refused the copy." : "It did not reach the storage.",
      };
  let machine: Copies["machine"] = !state.startsWith("machine")
    ? null
    : {
        cardId: "studio",
        name: "studio",
        online: state !== "machine-offline",
        looked: true,
        folder: FOLDER,
        newest: night(state === "machine" ? 0 : 3),
        lacksSince: state === "machine" ? null : night(2),
        problem:
          state === "machine-behind" ? "disk-full" : state === "machine-other" ? "other-computer" : null,
      };
  const work = async () => {
    await wait();
    if (state === "slow") await new Promise((done) => setTimeout(done, SLOW_MS));
    if (state === "passkey-declined") throw new Error("Passkey confirmation cancelled.");
    if (state === "passkey-timeout") throw new Error("Passkey confirmation timed out. Try again.");
  };
  const source: CopiesSource = {
    prepare() {},
    async list() {
      await work();
      return copies;
    },
    async make() {
      await work();
      const made = copy(Date.now(), "asked");
      copies = [made, ...copies];
      problem = null;
      return made;
    },
    async read({ name, bytes }, onBytes) {
      for (const part of [0.25, 0.5, 0.75]) {
        await wait();
        onBytes(bytes * part);
      }
      if (state === "download-stops")
        throw new Error("The download stopped before the end, so nothing is saved. Try again.");
      return new Blob([JSON.stringify({ demo: name })]);
    },
    async recoveryKey() {
      await work();
      keySeen = true;
      return "demo-only-not-a-real-key-0123456789abcdefghi=";
    },
    async machines() {
      await wait();
      return state === "no-machines" ? [] : MACHINES;
    },
    async keepOn(cardId) {
      await work();
      const chosen = MACHINES.find((each) => each.cardId === cardId);
      machine = chosen
        ? {
            cardId: chosen.cardId,
            name: chosen.name,
            online: true,
            looked: false,
            folder: null,
            newest: null,
            lacksSince: copies[0]?.at ?? null,
            problem: null,
          }
        : null;
    },
  };
  return {
    source,
    status(): Copies {
      if (state === "not-now") throw new Error(REFUSED_INSTALLATION);
      const last = copies[0];
      return {
        missing: state === "no-storage" ? "storage" : state === "no-key" ? "recovery-key" : null,
        last: last
          ? {
              at: last.at,
              bytes: last.bytes,
              unknown: state === "unknown-entry" ? ["meta camera_zones", "plugin_kv camera/plan"] : [],
            }
          : null,
        problem,
        keySeen,
        machine,
      };
    },
  };
}
