// kitshn moves over to combined approvals by itself: a day after the update, once nothing stops it, and never without a
// copy. The start and its end are those of the button (identity-switch.ts). Once somebody turned them off, only a person
// turns them on again.
//
//   first alarm ──a day──▶ checks ──copy──▶ start ──▶ (identity-switch) ──▶ on
//                            └── something is missing: the next day again, and it says what
import { isRecord, type MemberId } from "@kitshn/core";
import { getMeta, putMeta } from "../db/store.ts";
import {
  identitySwitchState,
  moveBlockers,
  startNow,
  type Blocker,
  type IdentitySwitchSource,
} from "./identity-switch.ts";

export const MOVE_KEY = "identity-move";
const HOUR = 60 * 60_000;
export const MOVE_DAY_MS = 24 * HOUR;
/** Cloudflare can be away for a while. Only after this time is it worth a word. */
const SILENT_MS = 2 * MOVE_DAY_MS;
const BY = "kitshn" as MemberId;

type Missing = { readonly code: Blocker["code"] | "copy"; readonly message: string; readonly since: number };
type Move = { readonly due: number; readonly missing?: Missing } | { readonly never: true };

/** null: it never ran here, or this version cannot read it. Then the day begins again. */
function read(sql: SqlStorage): Move | null {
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
export const moveNever = (sql: SqlStorage) => write(sql, { never: true });

/** When the next step is due, for the alarm. null: there is none. */
export function moveDue(sql: SqlStorage): number | null {
  if (identitySwitchState(sql) !== "off") return null;
  const move = read(sql);
  return move === null ? 0 : "never" in move ? null : move.due;
}

/** What an owner can do so that kitshn moves, or null. */
export function moveWaits(sql: SqlStorage, now: number): string | null {
  const move = moveDue(sql) === null ? null : read(sql);
  if (move === null || "never" in move || !move.missing) return null;
  const { code, message, since } = move.missing;
  return code === "passkey-policy-unknown" && now - since < SILENT_MS ? null : message;
}

/** One step of the alarm. `copy` keeps a copy, and fails when none reached the storage. */
export async function moveByItself(
  source: IdentitySwitchSource & { copy(): Promise<void> },
  now: number,
): Promise<void> {
  const { sql } = source.storage;
  const due = moveDue(sql);
  if (due === null || due > now) return;
  const before = read(sql);
  if (before === null) return write(sql, { due: now + MOVE_DAY_MS });
  const had = "missing" in before ? before.missing : undefined;
  const wait = (code: Missing["code"], message: string, ms = MOVE_DAY_MS) =>
    // Somebody can turn it on, or off for good, while Cloudflare or the storage answers.
    moveDue(sql) === due &&
    write(sql, { due: now + ms, missing: { code, message, since: had?.code === code ? had.since : now } });

  const [stops] = moveBlockers(source, now, await source.passkeyPolicy());
  // A Pause ends soon, and says enough about itself.
  if (stops?.code === "paused") {
    if (moveDue(sql) === due) write(sql, { due: now + HOUR, ...(had && { missing: had }) });
    return;
  }
  if (stops)
    return void wait(stops.code, stops.message, stops.code === "passkey-policy-unknown" ? HOUR : MOVE_DAY_MS);
  try {
    await source.copy();
  } catch (error) {
    console.error("v3 no copy before the move to combined approvals", error);
    return void wait("copy", "kitshn could not keep a copy of itself. Look at Settings, Copies.");
  }
  const policy = await source.passkeyPolicy();
  const began = source.storage.transactionSync(() => {
    if (moveDue(sql) !== due) return false;
    // A start that ends without success tries again the next day.
    write(sql, { due: now + MOVE_DAY_MS });
    return startNow(source, BY, policy, null);
  });
  if (began) await source.changed();
}
