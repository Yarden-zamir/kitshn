// kitshn moves over to combined approvals by itself: a day after the update, once nothing stops it, and never without a
// copy. The start and its end are those of the button (identity-switch.ts). Once somebody turned them off, also before this
// version, only a person turns them on again.
//
//   first alarm ──a day──▶ checks ──copy──▶ start ──▶ (identity-switch) ──▶ on
//   new kitshn ───────────▶   │
//                             └── something is missing: the next day again, and it says what
import { isRecord, type MemberId } from "@kitshn/core";
import { deleteMeta, getMeta, putMeta } from "../db/store.ts";
import {
  identitySwitchState,
  moveBlockers,
  offBefore,
  startNow,
  type Blocker,
  type IdentitySwitchSource,
} from "./identity-switch.ts";

export const MOVE_KEY = "identity-move";
/** Somebody said no. It also goes into a copy, so a kitshn that comes back from one does not ask for it again. */
export const NO_MOVE_KEY = "identity-stays-off";
/**
 * The point in the history of Cloudflare right before the start, `{ at, bookmark }`. A last resort: nothing uses it, and
 * a later release could, for 30 days (`onNextSessionRestoreBookmark`). Whoever builds that has to bring kitshn back
 * closed, as `return.ts` does with a copy, because the kernel forgets everything after this point:
 *
 * 1. Access that somebody took away since comes back, and "sign out everywhere" is forgotten.
 * 2. A machine refuses rules that are older than its own, so their count has to jump ahead (`machine-policy:*`).
 * 3. Cloudflare and the machines keep what came later: Access apps, DNS records and releases of Sites.
 * 4. It forgets that it went back, and would move again the next day (`moveNever`).
 */
export const BOOKMARK_KEY = "identity-move-bookmark";
const HOUR = 60 * 60_000;
export const MOVE_DAY_MS = 24 * HOUR;
/** Cloudflare can be away for a while. Only after this time is it worth a word. */
const SILENT_MS = 2 * MOVE_DAY_MS;
const BY = "kitshn" as MemberId;

type Missing = { readonly code: Blocker["code"] | "copy"; readonly message: string; readonly since: number };
type Move =
  /** `fresh`: a new kitshn, which has nothing to lose yet, so it needs no copy. */
  { readonly due: number; readonly missing?: Missing; readonly fresh?: true } | { readonly never: true };

/** null: this version runs here for the first time, or cannot read it. Then the next alarm begins the day, whatever it came for. */
function read(sql: SqlStorage): Move | null {
  if (getMeta(sql, NO_MOVE_KEY) !== null) return { never: true };
  try {
    const value: unknown = JSON.parse(getMeta(sql, MOVE_KEY) ?? "null");
    return isRecord(value) && (value["never"] === true || typeof value["due"] === "number")
      ? (value as Move)
      : null;
  } catch {
    return null;
  }
}
const write = (sql: SqlStorage, move: Move) => putMeta(sql, MOVE_KEY, JSON.stringify(move));

/** Somebody turned them off, so kitshn does not turn them on again. Runs in the transaction of that. */
export const moveNever = (sql: SqlStorage) => putMeta(sql, NO_MOVE_KEY, "1");
/** A person turned them on by hand, so their earlier no is over. */
export const moveAgain = (sql: SqlStorage) => deleteMeta(sql, NO_MOVE_KEY);
/** A start of kitshn itself ended without success. */
export function moveFailed(sql: SqlStorage, { code, message }: Blocker, now: number): void {
  const move = read(sql);
  if (move !== null && !("never" in move)) write(sql, { ...move, missing: { code, message, since: now } });
}

/** A new kitshn got its first owner, so it does not wait a day. */
export const moveAtOnce = (sql: SqlStorage, now: number) => write(sql, { due: now, fresh: true });

/** Whether kitshn moves by itself. Not once somebody turned it off. */
export function movesByItself(sql: SqlStorage): boolean {
  const move = read(sql);
  return (move === null || !("never" in move)) && !offBefore(sql);
}
/** When the next step is due. null: there is none. */
export const moveDue = (sql: SqlStorage): number | null =>
  identitySwitchState(sql) === "off" ? dueOfMove(sql) : null;
/** The same while combined approvals are off. */
export function dueOfMove(sql: SqlStorage): number | null {
  const move = read(sql);
  return move === null || "never" in move ? null : move.due;
}

const INSTALLER = "Run the kitshn installer again. It repairs the passkey login.";
/** One thing to do for each, where the words of the button say only what is wrong. */
const TO_DO: Partial<Record<Missing["code"], string>> = {
  owner: "Give one person control of all of kitshn for good, with no approval.",
  "admin-host": "Remove the old address of kitshn, once nobody uses it any more.",
  setup: INSTALLER,
  cloudflare: INSTALLER,
  "passkey-policy": INSTALLER,
  "passkey-policy-unknown":
    "Cloudflare has not answered for days about the passkey login. Look at the API token under Settings, Infrastructure.",
};
/** What an owner can do so that kitshn moves, or null. */
export function moveWaits(sql: SqlStorage, now: number): string | null {
  const move = moveDue(sql) === null ? null : read(sql);
  if (move === null || "never" in move || !move.missing) return null;
  const { code, message, since } = move.missing;
  return code === "passkey-policy-unknown" && now - since < SILENT_MS ? null : (TO_DO[code] ?? message);
}

/**
 * One step of the alarm. `copy` keeps a copy, and fails when none reached the storage. null: this kitshn has no storage,
 * and moves without one. `bookmark` answers the point in the history of now.
 */
export async function moveByItself(
  source: IdentitySwitchSource & {
    readonly copy: (() => Promise<void>) | null;
    bookmark(): Promise<string>;
  },
  now: number,
): Promise<void> {
  const { sql } = source.storage;
  if (identitySwitchState(sql) !== "off") return;
  const before = read(sql);
  if (before === null) return offBefore(sql) ? moveNever(sql) : write(sql, { due: now + MOVE_DAY_MS });
  if ("never" in before || before.due > now) return;
  // An older version can have run in between, and it does not note an off here.
  if (offBefore(sql)) return moveNever(sql);
  // Whatever goes wrong from here on, also what nobody expects, the next try is later and not at once.
  let due = now + HOUR;
  write(sql, { ...before, due });
  const { missing: had, fresh } = before;
  const kept = fresh ? { fresh } : {};
  const wait = (code: Missing["code"], message: string, ms = MOVE_DAY_MS) =>
    // Somebody can turn it on, or off for good, while Cloudflare or the storage answers.
    moveDue(sql) === due &&
    write(sql, {
      ...kept,
      due: now + ms,
      missing: { code, message, since: had?.code === code ? had.since : now },
    });

  const [stops] = moveBlockers(source, now, await source.passkeyPolicy());
  // A Pause ends soon, and says enough about itself.
  if (stops?.code === "paused") {
    if (moveDue(sql) === due) write(sql, { ...kept, due: now + HOUR, ...(had && { missing: had }) });
    return;
  }
  if (stops)
    // A new kitshn has its login a moment later.
    return void wait(
      stops.code,
      stops.message,
      fresh || stops.code === "passkey-policy-unknown" ? HOUR : MOVE_DAY_MS,
    );
  if (moveDue(sql) !== due) return;
  // One copy a day is enough.
  due = now + MOVE_DAY_MS;
  write(sql, { ...before, due });
  try {
    if (!fresh) await source.copy?.();
  } catch (error) {
    console.error("v3 no copy before the move to combined approvals", error);
    return void wait("copy", "kitshn could not keep a copy of itself. Look at Settings, Copies.");
  }
  const policy = await source.passkeyPolicy();
  // The last wait before the start, so nothing but this lies between the two. Without it kitshn moves as well.
  const bookmark = await source.bookmark().catch((error: unknown) => {
    console.warn("v3 no bookmark before the move to combined approvals", error);
    return null;
  });
  const began = source.storage.transactionSync(() => {
    if (moveDue(sql) !== due) return false;
    const [late] = moveBlockers(source, Date.now(), policy);
    if (late) {
      wait(late.code, late.message);
      return false;
    }
    // A start that ends without success tries again the next day.
    write(sql, { ...kept, due: now + MOVE_DAY_MS });
    if (bookmark !== null) putMeta(sql, BOOKMARK_KEY, JSON.stringify({ at: Date.now(), bookmark }));
    return startNow(source, BY, policy, null);
  });
  if (began) await source.changed();
}
