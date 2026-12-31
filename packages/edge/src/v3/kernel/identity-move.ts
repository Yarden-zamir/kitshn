// kitshn moves over to combined approvals by itself, at once after the update, and never without a copy. Nobody can turn
// them off, and a no from an earlier version does not count any more (identity-switch.ts has the start and its end).
//
//   first alarm ──▶ checks ──copy──▶ start ──▶ (identity-switch) ──▶ on
//                     │
//                     └── something is missing: again in a few minutes, and Health says what
import {
  checkK105,
  isMachineCard,
  isRecord,
  type Card,
  type Graph,
  type MemberId,
  type WireId,
} from "@kitshn/core";
import { getMeta, holdsMembers, putMeta } from "../db/store.ts";
import type { InstallationRead } from "../shared/reads.ts";
import { awaitsResume } from "./closed.ts";
import { pauseModeOf } from "./op.ts";
import { loadGraph } from "./graph.ts";
import {
  approverBlockers,
  identitySwitchState,
  moveBlockers,
  NO_COPY,
  startNow,
  type Blocker,
  type IdentitySwitchSource,
} from "./identity-switch.ts";

export const MOVE_KEY = "identity-move";
/**
 * The point in the history of Cloudflare right before the start, `{ at, bookmark }`. A last resort: nothing uses it, and
 * a later release could, for 30 days (`onNextSessionRestoreBookmark`). Whoever builds that has to bring kitshn back
 * closed, as `return.ts` does with a copy, because the kernel forgets everything after this point:
 *
 * 1. Access that somebody took away since comes back, and "sign out everywhere" is forgotten.
 * 2. A machine refuses rules that are older than its own, so their count has to jump ahead (`machine-policy:*`).
 * 3. Cloudflare and the machines keep what came later: Access apps, DNS records and releases of Sites.
 * 4. It forgets that it went back, and would move again at once.
 */
export const BOOKMARK_KEY = "identity-move-bookmark";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Whoever repaired what was missing should not wait, because nobody can be asked for an approval until then. */
const SOON = 5 * MINUTE;
/** A copy that fails can cost a lot each time. */
const waitFor = (code: Missing["code"]) => (code === "copy" ? HOUR : SOON);
/** Cloudflare can be away for a moment, and so can anything else. Only after this time is it worth a word. */
const SILENT_MS = HOUR;
const BY = "kitshn" as MemberId;

type Missing = {
  readonly code: Blocker["code"] | "copy";
  readonly message: string;
  readonly since: number;
};
/** Where an attempt is, for whoever reads in Health that it takes too long. */
const STEPS = {
  checks: "It checks the settings of Cloudflare and of the machines.",
  copy: "It keeps a copy of itself first.",
  start: "It is about to start.",
  machines: "It waits until the machines take the new rules.",
} as const;
/**
 * `fresh`: a new kitshn began then. For a day it has nothing to lose, so it needs no copy. `copied`: when it kept one.
 * `from`: the first attempt of this version, or when kitshn began to wait for the machines. `step`: how far it came.
 */
type Move = {
  readonly due: number;
  readonly from?: number;
  readonly step?: keyof typeof STEPS;
  readonly missing?: Missing;
  readonly fresh?: number;
  readonly copied?: number;
};

/** null: this version runs here for the first time, or cannot read it. Then the first step is due now. */
function read(sql: SqlStorage): Move | null {
  try {
    const value: unknown = JSON.parse(getMeta(sql, MOVE_KEY) ?? "null");
    return isRecord(value) && typeof value["due"] === "number" ? (value as Move) : null;
  } catch {
    return null;
  }
}
const write = (sql: SqlStorage, move: Move) => putMeta(sql, MOVE_KEY, JSON.stringify(move));

/** A start ended without success. After a Pause the next step is due at once, and nothing is missing. */
export function moveFailed(sql: SqlStorage, { code, message }: Blocker, now: number): void {
  const move = read(sql);
  if (code === "paused") write(sql, { ...move, due: now });
  else write(sql, { ...move, due: now + waitFor(code), missing: { code, message, since: now } });
}
/** A new kitshn got its first owner. */
export const moveAtOnce = (sql: SqlStorage, now: number) => write(sql, { due: now, fresh: now });

/** A copy that came back waits for an owner who presses Resume. */
const moves = (sql: SqlStorage) => identitySwitchState(sql) === "off" && awaitsResume(sql) === null;
/** Long ago. The alarm takes 0 for a mark of other work, which waits a minute (`alarmBegan`). */
const AT_ONCE = 1;
/**
 * When the next step is due. null: there is none, also during a Pause. This version never waits longer than an hour, so a
 * later time is from an earlier one, which waited a day.
 */
export function moveDue(sql: SqlStorage): number | null {
  if (!moves(sql) || pauseModeOf(sql) !== "off") return null;
  const due = read(sql)?.due;
  // Nobody is here yet. The first owner starts it (`moveAtOnce`).
  if (due === undefined) return holdsMembers(sql) ? AT_ONCE : null;
  return due > Date.now() + HOUR ? AT_ONCE : due;
}

const RUN = "Run the kitshn installer again";
const INSTALLER = `${RUN}. It completes the settings.`;
const COMMAND = "curl -fsSL https://kitshn.com/install.sh | sh -s -- --interactive";
/** One thing to do for each, where the words of the button say only what is wrong. */
const TO_DO: Partial<Record<Missing["code"], string>> = {
  owner: "Give one person control of all of kitshn for good, with no approval.",
  "admin-host": "Remove the old address of kitshn, once nobody uses it any more.",
  setup: INSTALLER,
  cloudflare: INSTALLER,
  "passkey-policy": `Somebody changed the passkey login in Cloudflare. ${RUN}. It makes that login again, or says what to set back in Cloudflare.`,
  "passkey-policy-unknown":
    "Cloudflare has not answered for hours about the passkey login. Look at the API token under Settings, Infrastructure.",
};
/** What kitshn waits for, and what an owner does about it, or null. */
export function moveWaits(sql: SqlStorage, now: number): InstallationRead["approvalsWait"] {
  const move = read(sql);
  if (identitySwitchState(sql) === "starting") return stuck(move, now);
  if (!moves(sql)) return null;
  // Read anew, so it goes once they changed the share.
  const [approvers] = approverBlockers(sql, now);
  if (approvers) return { text: approvers.message };
  if (move?.missing && move.missing.code !== "approvers") {
    const { code, message, since } = move.missing;
    if (code === "passkey-policy-unknown" && now - since < SILENT_MS) return null;
    const text = TO_DO[code] ?? message;
    return text.includes(RUN) ? { text, command: COMMAND } : { text };
  }
  // A Pause says enough about itself. What was missing is there now, and the next attempt finds it.
  return move?.missing || pauseModeOf(sql) !== "off" ? null : stuck(move, now);
}
/** Whether kitshn gets there by itself in a moment, so a call that needs an approval only has to come again. */
export const changesOver = (sql: SqlStorage, now: number): boolean =>
  identitySwitchState(sql) === "starting" || (moveDue(sql) !== null && moveWaits(sql, now) === null);
/** Whatever else holds it up, also what nobody thought of. */
const stuck = (move: Partial<Move> | null, now: number): InstallationRead["approvalsWait"] =>
  move?.from === undefined || now - move.from < HOUR
    ? null
    : {
        text: `kitshn has tried for more than an hour, and is still at this step: ${STEPS[move.step ?? "checks"]} ${RUN}. If it stays so, report the step.`,
        command: COMMAND,
      };

/** Whether nobody controls kitshn for good without a passkey. */
export const passkeyOnly = (graph: Graph, now: number): boolean =>
  checkK105(graph, now).ok &&
  !checkK105(graph, now, (_, wire) => graph.wires.get(wire)?.needsPasskey !== true).ok;

/** Who was here before kitshn moved, and the shares that count since then: `{ at, who, shares }`. For their map and Health. */
export const MOVED_KEY = "identity-moved";
const TOLD_MS = 28 * DAY;
/** Runs with the end of a start of kitshn itself. A new kitshn had nothing before. */
export function noteMoved(sql: SqlStorage, now: number, shares: readonly WireId[]): void {
  const move = read(sql);
  if (move?.fresh !== undefined) return;
  const who = [...loadGraph(sql).members.values()].flatMap((member) =>
    member.kind === "leaf" && member.verifier === "person" ? [member.id] : [],
  );
  putMeta(sql, MOVED_KEY, JSON.stringify({ at: now, who, shares }));
}
/** When kitshn moved, for somebody who was here before, within four weeks. */
export function movedFor(sql: SqlStorage, viewer: MemberId, now: number): number | null {
  const text = getMeta(sql, MOVED_KEY);
  if (text === null) return null;
  const { at, who } = JSON.parse(text) as { at: number; who: string[] };
  return now - at < TOLD_MS && who.includes(viewer) ? at : null;
}

/** The shares that gave nothing until kitshn moved, within four weeks. An owner decides whether each one may stay. */
export function sharesSinceMove(sql: SqlStorage, now: number): readonly WireId[] {
  const text = getMeta(sql, MOVED_KEY);
  if (text === null) return [];
  const { at, shares = [] } = JSON.parse(text) as { at: number; shares?: WireId[] };
  return now - at < TOLD_MS ? shares : [];
}

/**
 * One step of the alarm. `copy` keeps a copy, and fails when none reached the storage. null: this kitshn has no storage,
 * and moves without one. `bookmark` answers the point in the history of now.
 */
export async function moveByItself(
  /** `demo`: the machines of its map are made up, so none of them holds a rule. */
  source: IdentitySwitchSource & { bookmark(): Promise<string>; readonly demo: boolean },
  now: number,
): Promise<void> {
  const { sql } = source.storage;
  const before = moveDue(sql);
  if (before === null || before > now) return;
  // Whatever goes wrong from here on, also what nobody expects, the next try is later and not at once.
  const due = now + HOUR;
  const { missing: had, fresh: began, copied, from: tried } = read(sql) ?? {};
  // Until now, something was in the way that Health named.
  const from = had ? now : (tried ?? now);
  const fresh = began !== undefined && now - began < DAY;
  let next: Move = {
    due,
    from,
    step: "checks",
    ...(fresh ? { fresh: began } : {}),
    ...(copied === undefined ? {} : { copied }),
  };
  write(sql, { ...next, ...(had && { missing: had }) });
  // The update closed the connection of every machine. One that can have an old daemon gets a minute to come back, because
  // only a connected one keeps kitshn waiting for its update.
  const old = ({ id }: Card) => source.maybeOld(id);
  if (
    tried === undefined &&
    !source.demo &&
    [...loadGraph(sql).cards.values()].filter(isMachineCard).some(old)
  )
    return write(sql, { ...next, due: now + MINUTE, ...(had && { missing: had }) });
  const wait = (code: Missing["code"], message: string) =>
    write(
      sql,
      code === "paused"
        ? { ...next, due: now }
        : {
            ...next,
            due: now + waitFor(code),
            missing: { code, message, since: had?.code === code ? had.since : now },
          },
    );

  const [stops] = moveBlockers(source, now, await source.passkeyPolicy());
  if (stops) return wait(stops.code, stops.message);
  // One copy a day is enough.
  if (!fresh && source.copy && (copied === undefined || now - copied >= DAY)) {
    write(sql, { ...next, step: "copy" });
    try {
      await source.copy();
    } catch (error) {
      console.error("v3 no copy before the move to combined approvals", error);
      return wait("copy", NO_COPY);
    }
    next = { ...next, step: "start", copied: now };
    write(sql, next);
  }
  const policy = await source.passkeyPolicy();
  // The last wait before the start, so nothing but this lies between the two. Without it kitshn moves as well.
  const bookmark = await source.bookmark().catch((error: unknown) => {
    console.warn("v3 no bookmark before the move to combined approvals", error);
    return null;
  });
  const started = source.storage.transactionSync(() => {
    if (moveDue(sql) === null) return false;
    const [late] = moveBlockers(source, Date.now(), policy);
    if (late) {
      wait(late.code, late.message);
      return false;
    }
    if (bookmark !== null) putMeta(sql, BOOKMARK_KEY, JSON.stringify({ at: Date.now(), bookmark }));
    const alone = fresh && (source.demo || ![...loadGraph(sql).cards.values()].some(isMachineCard));
    write(sql, { ...next, from: Date.now(), step: "machines" });
    return startNow(source, BY, policy, alone);
  });
  if (started) await source.changed();
}
