// How long kitshn keeps what is over (`history/kept`). An owner sees it in Settings and at the end of History.
import type { ChangeSummary } from "@kitshn/core/history";
import { BY_CALL, decides, KITSHN_ROOM_ID, lost, roomTarget, said, type MemberId } from "@kitshn/core";
import { HISTORY_KEPT_MIN_DAYS, historySteps, type HistoryKept } from "@kitshn/core/history";
import { Schema } from "effect";
import { HISTORY_KEPT_KEY, historyKept, putMeta } from "../db/store.ts";
import { callOp } from "../plugins/contract.ts";

const Days = Schema.Int.check(
  Schema.makeFilter((days: number) =>
    days >= HISTORY_KEPT_MIN_DAYS
      ? undefined
      : `at least ${HISTORY_KEPT_MIN_DAYS} days: the same call can come back for that long, and kitshn then looks here for what it did`,
  ),
);
const Input = Schema.Struct({
  /** Changes and requests go so many days after they are over. */
  days: Schema.optionalKey(Days),
  jobDays: Schema.optionalKey(Days),
  /** At most so many changes stay, the newest ones. */
  changes: Schema.optionalKey(
    Schema.Int.check(Schema.makeFilter((count: number) => (count >= 1 ? undefined : "at least 1 change"))),
  ),
}).check(
  Schema.makeFilter((input) =>
    Object.values(input).every((each) => each === undefined) ? "Supply days, jobDays or changes." : undefined,
  ),
);

const shorter = (before: HistoryKept, next: HistoryKept) =>
  (["days", "jobDays", "changes"] as const).some((key) => next[key] < before[key]);

/** `diagnostics.set_history`, beside the plan of the account. */
export const setHistory = (
  sql: SqlStorage,
  /** Leaves a line in History. */
  changed: (memberId: MemberId, summary: ChangeSummary) => void,
  /** Every owner hears of a shorter time: somebody can want to hide what they did. */
  tellOwners: (memberId: MemberId, did: string) => void,
) =>
  callOp({
    description:
      "Say how long this kitshn keeps its History: changes and requests for `days` (90 by default), Jobs for `jobDays` (30), and at most the newest `changes` (5,000). Only what you name changes. What is older goes for good within some days, the last 7 days always stay, and a longer time brings nothing back. Every owner gets a message about a shorter time, on each device with notifications. A longer time takes more space in the database of kitshn, and searches read more. A request that something still needs stays longer.",
    input: Input,
    output: Schema.Struct({ days: Schema.Int, jobDays: Schema.Int, changes: Schema.Int }),
    level: "control",
    requires: () => [{ ...roomTarget(KITSHN_ROOM_ID), level: "control" as const }],
    ask: { text: "change how long this kitshn keeps its History" },
    shows: {
      days: decides.line((days: number | undefined) =>
        days === undefined ? null : said`kitshn keeps changes and requests for ${days} days.`,
      ),
      jobDays: decides.line((days: number | undefined) =>
        days === undefined ? null : said`kitshn keeps Jobs for ${days} days.`,
      ),
      changes: decides.line((count: number | undefined) =>
        count === undefined ? null : said`kitshn keeps at most the newest ${count} changes.`,
      ),
    },
    after: (input) => {
      const now = historyKept(sql);
      return shorter(now, { ...now, ...input })
        ? lost(
            `What is older goes for good. Undo works only for a change that is still there. The last ${HISTORY_KEPT_MIN_DAYS} days always stay.`,
          )
        : BY_CALL;
    },
    run: async ({ caller }, input) => {
      const before = historyKept(sql);
      const next = { ...before, ...input };
      const steps = historySteps(before, next);
      if (steps !== "") {
        putMeta(sql, HISTORY_KEPT_KEY, JSON.stringify(next));
        changed(caller.memberId, `diagnostics.set_history ${steps}`);
        if (shorter(before, next)) tellOwners(caller.memberId, `shortened History: ${steps}`);
      }
      return next;
    },
  });
