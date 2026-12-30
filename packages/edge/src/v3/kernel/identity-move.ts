// kitshn moves over to combined approvals by itself: a day after the update, once nothing stops it, and never without a
// copy. The start and its end are those of the button (identity-switch.ts). Once somebody turned them off, also before this
// version, only a person turns them on again.
//
//   first alarm ──a day──▶ checks ──copy──▶ start ──▶ (identity-switch) ──▶ on
//   new kitshn ───────────▶   │
//                             └── something is missing: the next day again, and it says what
import { checkK105, isRecord, type MemberId, type WireId } from "@kitshn/core";
import { deleteMeta, getMeta, putMeta } from "../db/store.ts";
import { awaitsResume } from "./closed.ts";
import { loadGraph } from "./graph.ts";
import {
  approverBlockers,
  identitySwitchedOn,
  identitySwitchState,
  moveBlockers,
  namesOfShares,
  offBefore,
  startNow,
  turnedOnByPerson,
  type Blocker,
  type IdentitySwitchSource,
} from "./identity-switch.ts";

export const MOVE_KEY = "identity-move";
/** The last word of a person: `1` for a no, `0` for a yes. It also goes into a copy, so it holds after a return too. */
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

type Missing = {
  readonly code: Blocker["code"] | "copy" | "shares";
  readonly message: string;
  readonly since: number;
};
type Move =
  /** `fresh`: when a new kitshn began. For a day it has nothing to lose, so it needs no copy. */
  { readonly due: number; readonly missing?: Missing; readonly fresh?: number } | { readonly never: true };

/** null: this version runs here for the first time, or cannot read it. Then the next alarm begins the day, whatever it came for. */
function read(sql: SqlStorage): Move | null {
  if (getMeta(sql, NO_MOVE_KEY) === "1") return { never: true };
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
/** The last word of a person here. It counts for more than the one of an older copy. null: nobody said any. */
export function wordOnMove(sql: SqlStorage): "no" | "yes" | null {
  const on = identitySwitchedOn(sql);
  if (!on && !movesByItself(sql)) return "no";
  // An older version keeps only in History that somebody turned them on.
  return getMeta(sql, NO_MOVE_KEY) !== null || (on && turnedOnByPerson(sql)) ? "yes" : null;
}
export function keepWord(sql: SqlStorage, word: ReturnType<typeof wordOnMove>): void {
  if (word === "no") moveNever(sql);
  else if (word === "yes") moveAgain(sql);
}
/** A person turned them on by hand, so their earlier no is over. */
export const moveAgain = (sql: SqlStorage) => putMeta(sql, NO_MOVE_KEY, "0");
/** A start of kitshn itself ended without success. */
export function moveFailed(sql: SqlStorage, { code, message }: Blocker, now: number): void {
  const move = read(sql);
  if (move !== null && !("never" in move)) write(sql, { ...move, missing: { code, message, since: now } });
}

/** A new kitshn got its first owner, so it does not wait a day. */
export const moveAtOnce = (sql: SqlStorage, now: number) => write(sql, { due: now, fresh: now });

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

const INSTALLER = "Run the kitshn installer again. It completes the settings.";
/** One thing to do for each, where the words of the button say only what is wrong. */
const TO_DO: Partial<Record<Missing["code"], string>> = {
  owner: "Give one person control of all of kitshn for good, with no approval.",
  "admin-host": "Remove the old address of kitshn, once nobody uses it any more.",
  setup: INSTALLER,
  cloudflare: INSTALLER,
  "passkey-policy":
    "Somebody changed the passkey login in Cloudflare. Run the kitshn installer again. It makes that login again, or says what to set back in Cloudflare.",
  "passkey-policy-unknown":
    "Cloudflare has not answered for days about the passkey login. Look at the API token under Settings, Infrastructure.",
};
/** What an owner can do before kitshn moves, or null. `stops`: it waits for that. */
export function moveWaits(
  sql: SqlStorage,
  now: number,
): { readonly text: string; readonly stops: boolean } | null {
  const move = moveDue(sql) === null ? null : read(sql);
  if (move === null || "never" in move) return null;
  // Read anew: an owner knows it before the day is over, and it goes once they changed the share.
  const [approvers] = approverBlockers(sql, now);
  if (approvers) return { text: approvers.message, stops: true };
  if (move.missing && move.missing.code !== "approvers") {
    const { code, message, since } = move.missing;
    return code === "passkey-policy-unknown" && now - since < SILENT_MS
      ? null
      : { text: TO_DO[code] ?? message, stops: true };
  }
  // Whoever has no other way can turn it off only with the installer, once their passkey does not work.
  const graph = loadGraph(sql);
  const open = (_: MemberId, wire: WireId) => graph.wires.get(wire)?.needsPasskey !== true;
  return checkK105(graph, now).ok && !checkK105(graph, now, open).ok
    ? {
        text: "Every full control of kitshn needs a passkey. Give one person control without it.",
        stops: false,
      }
    : null;
}

/** Who was here before kitshn moved, for one line on their map: `{ at, who }`. */
export const MOVED_KEY = "identity-moved";
const TOLD_MS = 28 * MOVE_DAY_MS;
/** Runs with the end of a start of kitshn itself. A new kitshn had nothing before. */
export function noteMoved(sql: SqlStorage, now: number): void {
  const move = read(sql);
  if (move !== null && "fresh" in move) return;
  const who = [...loadGraph(sql).members.values()].flatMap((member) =>
    member.kind === "leaf" && member.verifier === "person" ? [member.id] : [],
  );
  putMeta(sql, MOVED_KEY, JSON.stringify({ at: now, who }));
}
/** When kitshn moved, for somebody who was here before, within four weeks. */
export function movedFor(sql: SqlStorage, viewer: MemberId, now: number): number | null {
  const text = getMeta(sql, MOVED_KEY);
  if (text === null) return null;
  const { at, who } = JSON.parse(text) as { at: number; who: string[] };
  return now - at < TOLD_MS && who.includes(viewer) ? at : null;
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
  if (before !== null && ("never" in before || before.due > now)) return;
  // A copy came back. The day begins once an owner looked at it and pressed Resume.
  if (awaitsResume(sql) !== null) return void (before && deleteMeta(sql, MOVE_KEY));
  if (before === null) return offBefore(sql) ? moveNever(sql) : write(sql, { due: now + MOVE_DAY_MS });
  // An older version can have run in between, and it does not note an off here.
  if (offBefore(sql)) return moveNever(sql);
  // Whatever goes wrong from here on, also what nobody expects, the next try is later and not at once.
  let due = now + HOUR;
  write(sql, { ...before, due });
  const { missing: had } = before;
  const fresh = before.fresh !== undefined && now - before.fresh < MOVE_DAY_MS;
  const kept = fresh ? { fresh: before.fresh } : {};
  const wait = (code: Missing["code"], message: string, ms = MOVE_DAY_MS) =>
    // Somebody can turn it on, or off for good, while Cloudflare or the storage answers.
    moveDue(sql) === due &&
    write(sql, {
      ...kept,
      due: now + ms,
      missing: { code, message, since: had?.code === code ? had.since : now },
    });

  // Only a copy that came back brings such shares here. Nothing that stood still starts without a person.
  const shares = namesOfShares(sql);
  if (shares !== null)
    return void wait(
      "shares",
      `These shares came back with a copy, need several approvals and give nothing now: ${shares}. kitshn does not start them by itself. If they are right, turn on combined approvals in Settings.`,
    );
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
    return startNow(source, BY, policy, null, fresh);
  });
  if (began) await source.changed();
}
