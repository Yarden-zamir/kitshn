// The operations that take the data of an app back to an earlier time (#674).
import {
  BY_CALL,
  READS,
  TARGET,
  leftOut,
  line,
  utcTime,
  type AskLine,
  type CardId,
  type MemberId,
} from "@kitshn/core";
import { Schema } from "effect";
import { CardIdSchema, PluginError, callOp, onCard, type PluginOp } from "./contract.ts";

/** What the card page shows of the last change of the time. Times are milliseconds since 1970. */
const LastChange = Schema.Struct({
  /** Names this change for `site.undo_go_back`. */
  change: Schema.Int,
  kind: Schema.Literals(["back", "undo"]),
  state: Schema.Literals(["closing", "restoring", "checking", "reopening", "open", "undone", "failed"]),
  to: Schema.Number,
  by: Schema.String,
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  undo: Schema.NullOr(Schema.Struct({ at: Schema.Number, until: Schema.Number })),
  problem: Schema.NullOr(Schema.String),
  /** Old rows that the settings of today would refuse. They stay readable. */
  shapeProblem: Schema.NullOr(Schema.String),
  /** Hook calls that waited just before and left with the later data. */
  left: Schema.Int,
  /** Uploaded files that the old data names and that are gone. null: kitshn has not looked yet. */
  missing: Schema.NullOr(Schema.Struct({ names: Schema.Array(Schema.String), count: Schema.Int })),
});
export type SiteLastChange = typeof LastChange.Type;

export type TimeChange = { readonly to: number } | { readonly undo: number };

export interface SiteTime {
  /** Why this app cannot change its time at all, such as one that runs on a machine, or null. */
  unable(cardId: CardId): string | null;
  /** The app is closed while its time changes. */
  closed(cardId: CardId): boolean;
  /** Why this change cannot start now, or null. */
  problem(cardId: CardId, change: TimeChange, now: number): string | null;
  /** Starts the change and answers its number. The app closes, changes and opens again on its own. */
  start(cardId: CardId, change: TimeChange, memberId: MemberId): number;
  last(cardId: CardId, now: number): SiteLastChange | null;
  /** The number of this very change, while it goes on for the same Member. */
  goesOn(cardId: CardId, change: TimeChange, memberId: MemberId): number | null;
}

/** What `site.go_back` and `site.undo_go_back` ask for, or null for another operation. */
export function timeChangeOf(op: string, input: unknown): TimeChange | null {
  const { to, change } = (input ?? {}) as { readonly to?: unknown; readonly change?: unknown };
  if (op === "site.go_back" && typeof to === "string") return { to: timeOf(to) };
  return op === "site.undo_go_back" && typeof change === "number" ? { undo: change } : null;
}

export const CHANGES_TIME = "The app changes its time now. Try again when it is open.";

const DAYS_30 = 30 * 24 * 60 * 60 * 1000;
const Time = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?Z$/));
function timeOf(to: string): number {
  const at = Date.parse(to);
  if (!Number.isFinite(at))
    throw new PluginError("invalid", "Give a real UTC time, such as 2026-01-31T10:05:00Z.");
  return at;
}

/** What every change of the time does, in the words of the approver. */
const ALWAYS: readonly AskLine[] = [
  line.change(
    "The app closes for up to half a minute. Access, address, release and settings stay as they are now.",
  ),
  line.change("What went out stays out. No mail or webhook goes out a second time."),
  line.change("Uploaded files are not part of it. A file that was deleted since then stays deleted."),
];
/** Between the page and the last yes, people go on writing in the app. */
const DAY = 24 * 60 * 60 * 1000;
const UNTIL_THEN = line.change("That is also what people write in it from now on, until this runs.");
const EACH_PROVES = line.detail("Each approver confirms with a passkey.");

export function siteTimeOps(config: { readonly time: SiteTime }) {
  const { time } = config;
  const check = (cardId: CardId, change: TimeChange) => {
    const problem = time.unable(cardId) ?? time.problem(cardId, change, Date.now());
    if (problem !== null) throw new PluginError("invalid", problem);
  };
  return {
    go_back: callOp({
      description:
        "Take the data of an Active Site back to an earlier time of the last 30 days. Only its database changes. A person confirms it with a passkey, so an agent asks. site.time shows the progress. site.undo_go_back brings the later data back for 30 days.",
      input: Schema.Struct({ cardId: CardIdSchema, to: Time }),
      output: Schema.Struct({ change: Schema.Int }),
      ...onCard("control"),
      personPasskey: () => "asks",
      already({ cardId, to }, memberId) {
        const seq = time.goesOn(cardId, { to: timeOf(to) }, memberId);
        return seq === null ? null : { change: seq };
      },
      ask: { text: "take the data of {card} back to {to}" },
      headline: ({ to }) => `Take the data of an app back to ${utcTime(timeOf(to))}`,
      shows: {
        cardId: TARGET,
        to: leftOut("Lines of its own say the time and what leaves the app."),
      },
      after: BY_CALL,
      oneTimeReview({ cardId, to }) {
        const at = timeOf(to);
        check(cardId, { to: at });
        return [
          line.change(`Everything written in the app after ${utcTime(at)} leaves it.`),
          UNTIL_THEN,
          line.change("Undo brings that back for 30 days, with the calls that wait now."),
          ...ALWAYS,
          EACH_PROVES,
          line.final("After 30 days, what leaves the app now is gone for good."),
        ];
      },
      async run(context, { cardId, to }) {
        const change = { to: timeOf(to) };
        check(cardId, change);
        return { change: time.start(cardId, change, context.caller.memberId) };
      },
    }),
    undo_go_back: callOp({
      description:
        "Undo a site.go_back: the app gets the data back that it held just before. Name the change number of site.time. A person confirms it with a passkey, so an agent asks.",
      input: Schema.Struct({ cardId: CardIdSchema, change: Schema.Int }),
      output: Schema.Struct({ change: Schema.Int }),
      ...onCard("control"),
      personPasskey: () => "asks",
      already({ cardId, change }, memberId) {
        const seq = time.goesOn(cardId, { undo: change }, memberId);
        return seq === null ? null : { change: seq };
      },
      ask: { text: "undo going back in {card}" },
      headline: () => "Undo going back to an earlier time",
      shows: { cardId: TARGET, change: leftOut("A line of its own says which data comes back.") },
      after: BY_CALL,
      oneTimeReview({ cardId, change }) {
        check(cardId, { undo: change });
        const last = time.last(cardId, Date.now());
        return [
          line.change(`The app gets the data back that it held on ${utcTime(last!.undo!.at)}.`),
          line.change(
            `Everything written in the app after ${utcTime(last!.undo!.at)} leaves it. To see it again, go back to a time before this Undo.`,
          ),
          UNTIL_THEN,
          ...ALWAYS,
          EACH_PROVES,
          // A request lives for a day (`ASK_TTL_MS`).
          ...(last!.undo!.until < Date.now() + DAY
            ? [
                line.change(
                  `This Undo works until ${utcTime(last!.undo!.until)}. Then this request ends too.`,
                ),
              ]
            : []),
          line.final("After 30 days, what leaves the app now is gone for good."),
        ];
      },
      async run(context, { cardId, change }) {
        check(cardId, { undo: change });
        return { change: time.start(cardId, { undo: change }, context.caller.memberId) };
      },
    }),
    time: callOp({
      description:
        "Whether the data of an Active Site can go back to an earlier time, how far, and how the last site.go_back or site.undo_go_back went.",
      input: Schema.Struct({ cardId: CardIdSchema }),
      output: Schema.Struct({
        /** Why it cannot, or null when it can. */
        unable: Schema.NullOr(Schema.String),
        earliest: Schema.Number,
        last: Schema.NullOr(LastChange),
      }),
      ...onCard("control"),
      read: "rule",
      shows: { cardId: TARGET },
      after: READS,
      async run({ now }, { cardId }) {
        const unable = time.unable(cardId);
        return { unable, earliest: now - DAYS_30, last: unable === null ? time.last(cardId, now) : null };
      },
    }),
  } satisfies Record<string, PluginOp>;
}
