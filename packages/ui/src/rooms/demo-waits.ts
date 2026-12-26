// What the cards of `?demo=1` wait for: `/?demo=1&waits=<state>` with one of `WAIT_STATES`, such as
// `/?demo=1&waits=update`. Open the machine `studio` or `pi`, or the app `trek-site`.
import type { AddressWait, CardId, OpenWork, UpdateWait } from "@kitshn/core/client";
import type { RoomsSnapshot } from "./source.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const WAIT_STATES = [
  /** `studio`: one terminal, for two hours. Health does not name it. */
  "update",
  /** `studio`: more is open, for more than a day. Health names it. */
  "update-long",
  /** `studio`: what is open belongs to people whose work the viewer may not see. */
  "update-hidden",
  /** `studio`: a terminal and a deploy, and only the deploy. */
  "update-deploy",
  "update-only-deploy",
  "update-starting",
  /** `studio`: its daemon is too old to say why. */
  "update-old",
  "update-failed",
  /** `studio`: one connection of four, for ten minutes and for two hours. */
  "tunnel",
  "tunnel-long",
  /** `studio`: large answers get lost, and what kitshn did about it helped. */
  "tunnel-lost",
  "tunnel-changed",
  /** `pi` and `trek-site`. */
  "runs",
  /** `trek-site`, while the data comes back, and when it does not open. */
  "closed",
  "closed-stuck",
  /** `trek-site`: its address at `workers.dev` can ask for a login, or has no room. */
  "address-login",
  "address-full",
  /** `studio`: it joined just now, and kitshn still makes the address of its Sessions. */
  "address-machine",
  /** `trek-site`: its new files start nothing. */
  "files",
  /** `trek-site`: its storage does not take its newest settings. */
  "settings",
] as const;
export type WaitState = (typeof WAIT_STATES)[number];

const stateOf = (): WaitState | null => {
  const asked = new URLSearchParams(window.location.search).get("waits");
  return WAIT_STATES.find((state) => state === asked) ?? null;
};

const OPEN: readonly (readonly [OpenWork, string])[] = [
  ["terminal", "Alex"],
  ["command", "Sam"],
  ["command", "Sam"],
  ["logs", "Alex"],
];

export function demoWaits(state: WaitState | null = stateOf()) {
  const now = Date.now();
  const open = (shown: number, count: number): Pick<UpdateWait, "count" | "open"> => ({
    count,
    open: OPEN.slice(0, count).map(([what, who], at) => ({
      jobId: `open-${at}`,
      ...(at < shown ? { what, who } : { what: null, who: null }),
    })),
  });
  const deploy = { jobId: "deploy", what: "deploy", who: "Alex", stays: "riffle" } as const;
  const updates: Partial<Record<WaitState, UpdateWait>> = {
    update: { why: "open", since: now - 2 * HOUR, ...open(1, 1) },
    "update-long": { why: "open", since: now - 26 * HOUR, ...open(4, 4) },
    "update-hidden": { why: "open", since: now - 2 * HOUR, ...open(0, 2) },
    "update-deploy": { why: "open", since: now - 2 * HOUR, count: 2, open: [...open(1, 1).open, deploy] },
    "update-only-deploy": { why: "open", since: now - 2 * HOUR, count: 1, open: [deploy] },
    "update-starting": { why: "starting", since: now - MINUTE, ...open(0, 0) },
    "update-old": { why: "unsaid", since: now - 2 * HOUR, ...open(0, 0) },
    "update-failed": { why: "failed", since: null, ...open(0, 0) },
  };
  const update = state === null ? undefined : updates[state];
  const single = state === "tunnel" ? 10 * MINUTE : state === "tunnel-long" ? 2 * HOUR : null;
  const large =
    state === "tunnel-lost"
      ? { lostSince: now - 4 * MINUTE }
      : state === "tunnel-changed"
        ? { changedAt: now - 2 * HOUR }
        : null;
  const stuck = state === "closed-stuck";
  const addresses: Partial<Record<WaitState, AddressWait>> = {
    "address-login": {
      text: "Everyone may open this page, but it can ask for a login: Access protects all Workers of your Cloudflare account. An owner of the account can turn that off, or make an exception for the Worker of this page.",
      link: "https://dash.cloudflare.com/?to=/:account/workers-and-pages",
    },
    "address-full": {
      text: "Your Cloudflare account has no room for another Worker, and each page without a domain needs one. Delete a page or a Worker that you do not need, or give this page an address on a domain of yours.",
    },
    "address-machine": {
      text: "kitshn makes its address at Cloudflare now. Commands, terminals and copies wait for that.",
    },
  };
  const address = state === null ? undefined : addresses[state];
  return {
    /** The snapshot with the waits of the state. */
    in(snapshot: RoomsSnapshot): RoomsSnapshot {
      const studio = snapshot.connections?.["studio"];
      if (state === null || studio === undefined) return snapshot;
      return {
        ...snapshot,
        connections: {
          ...snapshot.connections,
          studio: {
            ...studio,
            ...(update === undefined ? {} : { update }),
            ...(single === null
              ? {}
              : { tunnel: { state: "ready", observedAt: now, singleSince: now - single } }),
            ...(large === null ? {} : { tunnel: { state: "ready", observedAt: now, large } }),
          },
        },
        waits: {
          runs:
            state === "runs"
              ? [
                  {
                    cardId: "trek-site" as CardId,
                    machines: ["pi" as CardId],
                    count: 3,
                    since: now - 2 * HOUR,
                  },
                ]
              : [],
          closed:
            stuck || state === "closed"
              ? {
                  "trek-site": {
                    since: now - (stuck ? 12 * MINUTE : MINUTE / 2),
                    to: now - 5 * HOUR,
                    stuck,
                    undo: stuck ? { change: 1, at: now - 12 * MINUTE } : null,
                  },
                }
              : {},
          ...(address && { address: { [state === "address-machine" ? "studio" : "trek-site"]: address } }),
          ...(state === "files" && { files: ["trek-site" as CardId] }),
          ...(state === "settings" && { settings: { "trek-site": "timed runs" } }),
        },
      };
    },
  };
}
