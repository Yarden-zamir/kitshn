// The operations that take the data of an app back to an earlier time (#674), and the work that comes back with it.
import { BY_CALL, READS, line, lost, type AskLine, type CardId, type MemberId } from "@kitshn/core";
import { Schema } from "effect";
import type { WaitingWork } from "../site/go-back.ts";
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
  /** Uploaded files that the old data names and that are gone. null: kitshn has not looked yet. */
  missing: Schema.NullOr(Schema.Struct({ names: Schema.Array(Schema.String), count: Schema.Int })),
});
export type SiteLastChange = typeof LastChange.Type;

const Waiting = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["call", "schedule", "event"]),
  name: Schema.String,
  since: Schema.Number,
  targetCard: Schema.NullOr(Schema.String),
  /** Whether it went out already, before the app went back: when, or `unsent`, or `unsure`. */
  fate: Schema.Union([Schema.Number, Schema.Literals(["unsent", "unsure"])]),
});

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
}

export const CHANGES_TIME = "The app changes its time now. Try again when it is open.";

const DAYS_30 = 30 * 24 * 60 * 60 * 1000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A time for people. Whoever approves can live in another time zone, so it says which one it is. */
export function utcTime(at: number): string {
  const [date, time] = new Date(at).toISOString().split("T") as [string, string];
  const [year, month, day] = date.split("-") as [string, string, string];
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${time.slice(0, 8)} UTC`;
}

const Time = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?Z$/));
function timeOf(to: string): number {
  const at = Date.parse(to);
  if (!Number.isFinite(at))
    throw new PluginError("invalid", "Give a real UTC time, such as 2026-01-31T10:05:00Z.");
  return at;
}

const DECIDED = {
  run: "The call goes out, also if it went out before. Undo cannot take back what it does.",
  drop: "The call goes for good.",
};

/** What every change of the time does, in the words of the approver. */
const ALWAYS: readonly AskLine[] = [
  line.change("The app closes for a moment. Access, address, release and settings stay as they are now."),
  line.change("Work that waited then comes back as a list. Nothing of it runs until a person runs it."),
  line.change("Uploaded files are not part of it. A file that was deleted since then stays deleted."),
];

export function siteTimeOps(config: {
  readonly time: SiteTime;
  waiting(cardId: CardId): Promise<readonly WaitingWork[]>;
  decide(cardId: CardId, id: string, action: "run" | "drop"): Promise<"done" | "gone" | "full">;
}) {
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
      ask: { text: "take the data of {card} back to {to}" },
      headline: ({ to }) => `Take the data of an app back to ${utcTime(timeOf(to))}`,
      after: BY_CALL,
      oneTimeReview({ cardId, to }) {
        const at = timeOf(to);
        check(cardId, { to: at });
        return [
          line.change(`Everything written in the app after ${utcTime(at)} leaves it.`),
          line.change("Undo brings that back for 30 days. Mails and webhooks that went out stay sent."),
          ...ALWAYS,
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
      ask: { text: "undo going back in {card} (change {change})" },
      headline: () => "Undo going back to an earlier time",
      after: BY_CALL,
      oneTimeReview({ cardId, change }) {
        check(cardId, { undo: change });
        const last = time.last(cardId, Date.now());
        return [
          line.change(`The app gets the data back that it held on ${utcTime(last!.undo!.at)}.`),
          line.change(
            "What people wrote since then leaves the app. To see it again, go back to a time before this Undo.",
          ),
          ...ALWAYS,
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
      after: READS,
      async run({ now }, { cardId }) {
        const unable = time.unable(cardId);
        return { unable, earliest: now - DAYS_30, last: unable === null ? time.last(cardId, now) : null };
      },
    }),
    waiting: callOp({
      description:
        "List the hook calls, scheduled calls and new-row events that came back with site.go_back. They wait until a person runs or drops them.",
      input: Schema.Struct({ cardId: CardIdSchema }),
      output: Schema.Struct({ waiting: Schema.Array(Waiting) }),
      ...onCard("control"),
      read: "rule",
      after: READS,
      async run(_context, { cardId }) {
        // An app that never went back gets no object just to answer with nothing.
        if (time.unable(cardId) !== null || time.last(cardId, Date.now()) === null) return { waiting: [] };
        return { waiting: [...(await config.waiting(cardId))] };
      },
    }),
    waiting_decide: callOp({
      description:
        "Run or drop one entry of site.waiting. A person confirms it with a passkey, so an agent asks. A call that runs keeps its delivery id, so a target that got it before can tell.",
      input: Schema.Struct({
        cardId: CardIdSchema,
        id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
        action: Schema.Literals(["run", "drop"]),
      }),
      output: Schema.Struct({}),
      ...onCard("control"),
      personPasskey: () => "asks",
      ask: { text: "{action} the waiting work {id} of {card}" },
      headline: ({ action }) => `${action === "run" ? "Run" : "Drop"} a call that waited at an earlier time`,
      after: ({ action }) => lost(DECIDED[action]),
      oneTimeReview: ({ action }) => [line.final(DECIDED[action])],
      async run(_context, { cardId, id, action }) {
        switch (await config.decide(cardId, id, action)) {
          case "done":
            return {};
          case "gone":
            throw new PluginError("not-found", "This work does not wait any more. Someone decided on it.");
          case "full":
            throw new PluginError("invalid", "Too many calls wait in the queue of the app. Run it later.");
        }
      },
    }),
  } satisfies Record<string, PluginOp>;
}
