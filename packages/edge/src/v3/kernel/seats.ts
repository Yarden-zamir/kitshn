// `access/signed-in`: how many sign-in seats of the Cloudflare account are in use. A Site with a Wire to `Anyone who
// signs in` lets strangers take seats, and a full account locks out the people of this kitshn, so the reconciler closes
// such Sites to new logins while the count is unknown or at `SIGNED_IN_SEATS`.
import {
  KERNEL_SETS,
  SIGNED_IN_SEATS,
  isActive,
  signedInLevel,
  signedInOpen,
  type Graph,
} from "@kitshn/core";
import { SEATS_META_KEY, getMeta, putMeta } from "../db/store.ts";
import { CloudflareError } from "../plugins/cloudflare.ts";
import type { AccountApi } from "./cloudflare.ts";

/** One count a minute at most, however many people arrive. The reserve above `SIGNED_IN_SEATS` covers that minute. */
export const SEATS_EVERY_MS = 60_000;
/** A count this old says nothing: the usage tick makes a new one at least once an hour. */
export const SEATS_STALE_MS = 3 * 60 * 60_000;
const PER_PAGE = 1000;
/** A reconciler run makes 40 calls of its own, and the free plan allows 50 (K-406). */
const MAX_PAGES = 5;

interface Seats {
  /** The last count that Cloudflare answered, and when. */
  readonly used: number | null;
  readonly at: number;
  readonly triedAt: number;
  readonly error: string | null;
  /** So many counts in a row got no answer. */
  readonly fails?: number;
}

function readSeats(sql: SqlStorage): Seats | null {
  const raw = getMeta(sql, SEATS_META_KEY);
  return raw === null ? null : (JSON.parse(raw) as Seats);
}

/** The seats in use, or null while nobody knows. */
export function seatsUsed(sql: SqlStorage, now: number): number | null {
  const seats = readSeats(sql);
  return seats === null || now - seats.at >= SEATS_STALE_MS ? null : seats.used;
}

export const seatsDue = (sql: SqlStorage, now: number): boolean =>
  now - (readSeats(sql)?.triedAt ?? 0) >= SEATS_EVERY_MS;

/** Whether this login is newer than the last count, so it may have taken a seat that the count does not have. */
export const seatsMissed = (sql: SqlStorage, issuedAt: number): boolean =>
  (issuedAt + 1) * 1000 > (readSeats(sql)?.at ?? 0);

export const holdsSignedInWire = (graph: Graph, now: number): boolean =>
  [...graph.wires.values()].some(
    (wire) =>
      wire.who === KERNEL_SETS.signedIn.id &&
      isActive(wire, now) &&
      wire.targetKind === "card" &&
      signedInLevel(graph, wire.targetId, now) !== null,
  );

/**
 * Counts the seats and keeps the answer. A failed count keeps the last one until it is stale. Answers when a new count
 * can help: after 1, 2, 4 … minutes, at most an hour, and null when it cannot, as for a token that may not read them.
 */
export async function countSeats(sql: SqlStorage, account: AccountApi, now: number): Promise<number | null> {
  const keep = (seats: Omit<Seats, "triedAt">) =>
    putMeta(sql, SEATS_META_KEY, JSON.stringify({ ...seats, triedAt: now }));
  try {
    let used = 0;
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) throw new Error("the account has too many users to count");
      const users = await account.call<
        readonly { readonly access_seat?: unknown; readonly gateway_seat?: unknown }[] | null
      >("GET", `/accounts/${account.accountId}/access/users?per_page=${PER_PAGE}&page=${page}`);
      // The device client of Cloudflare takes one of the same seats.
      used += (users ?? []).filter((user) => user.access_seat !== false || user.gateway_seat === true).length;
      if ((users ?? []).length < PER_PAGE) break;
    }
    keep({ used, at: now, error: null });
    return null;
  } catch (error) {
    const denied = error instanceof CloudflareError && (error.status === 401 || error.status === 403);
    const last = denied ? null : readSeats(sql);
    const fails = denied ? 0 : (last?.fails ?? 0) + 1;
    keep({
      fails,
      used: last?.used ?? null,
      at: last?.at ?? 0,
      error: denied
        ? "The Cloudflare API token lacks Access: Users Read, so kitshn cannot count the sign-in seats."
        : "Cloudflare did not answer the count of the sign-in seats.",
    });
    // The error text can hold a path of the account, never a user.
    console.error("v3 sign-in seats not counted", error);
    return denied ? null : now + Math.min(SEATS_EVERY_MS * 2 ** (fails - 1), 60 * SEATS_EVERY_MS);
  }
}

/** Whether Sites that let anyone sign in take new people now, and why not. null: no Site does. */
export function signInStatus(sql: SqlStorage, graph: Graph, now: number) {
  if (!holdsSignedInWire(graph, now)) return null;
  const used = seatsUsed(sql, now);
  if (signedInOpen(used)) return { open: true, reason: null };
  return {
    open: false,
    reason:
      used === null
        ? (readSeats(sql)?.error ??
          "kitshn has not counted the sign-in seats of your Cloudflare account yet.")
        : `${used} sign-in seats of your Cloudflare account are in use, and new people stop at ${SIGNED_IN_SEATS}. Remove people in Cloudflare Zero Trust to free seats.`,
  };
}
