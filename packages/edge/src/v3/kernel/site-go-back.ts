// An Active Site goes back to an earlier time, with Undo (#674). The restore replaces the whole database of the app, so
// this record lives here: which step runs, and the point that Undo returns to. The app takes the steps
// (`site/go-back.ts`). Every step can be sent twice, so a lost reply or a restart only sends the last one again.
//
//   closing ── restoring ── checking ── open ── (Undo: closing … undone)
//      └─────────┴── reopening ── failed (the data did not change)
//
// An app opens only with data that went through its own `checking`. So an Undo that starts while the data does not open
// and then fails goes back to `checking` of the change that it wanted to undo.
import { PLACE_EDGE_ID, workloadDriver, type CardId, type MemberId, type SiteWait } from "@kitshn/core";
import { activeConfigOf, hasActiveFeatures } from "@kitshn/core/active-site";
import * as store from "../db/store.ts";
import { PluginError } from "../plugins/contract.ts";
import { CHANGES_TIME, type SiteLastChange, type TimeChange } from "../plugins/site-time.ts";
import { ADMISSION_MS } from "../shared/site-closed.ts";
import type { Carry, GoBackReply, GoBackStep, MissingFiles, Waits } from "../site/go-back.ts";

const KIND = "site-go-back";
/** Cloudflare keeps the history of a database this long. */
export const HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
/** A step that did not answer by then runs again. The longest one waits 12 seconds for calls that are out. */
const STEP_MS = 40_000;
/** A longer wait leaves the next step to the alarm. */
const LONG_WAIT_MS = 10_000;
const RETRY_MS = [1_000, 2_000, 5_000, 15_000, 60_000];
/** Nothing changed yet, so the app opens again instead of waiting for longer. */
const CLOSE_TRIES = 5;
/** The data is back but the app cannot open: from here on Undo is offered. */
const STUCK_TRIES = 3;
const FILE_TRIES = 3;
/** The card is in the bin or on a machine: look again now and then, in case it comes back. */
const ABSENT_MS = 5 * 60 * 1000;

export const GO_BACK_STATES = [
  "closing",
  "restoring",
  "checking",
  "reopening",
  "open",
  "undone",
  "failed",
] as const;
export type GoBackState = (typeof GO_BACK_STATES)[number];

/** The way back to the data that a change of the time replaced. */
interface WayBack {
  readonly bookmark: string;
  /** What was on its way when the app left that data (`ClosePlan.out`). */
  readonly out: Waits;
  /** When the app closed: the data of that moment comes back. */
  readonly at: number;
  readonly until: number;
}

export interface GoBackRecord {
  /**
   * Rises with each change of the time, so the app can tell a late step from the present one. It starts from the clock:
   * an app outlives this record when kitshn itself comes back from its export, and must not take the next change for an
   * old one.
   */
  readonly seq: number;
  readonly kind: "back" | "undo";
  readonly state: GoBackState;
  /** The time whose data the app shows, or will show. */
  readonly to: number;
  readonly by: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  /** Where the data comes from. The app finds it when it closes. */
  readonly target: string | null;
  /** What the settle step needs to know of the data before. */
  readonly carry: Carry | null;
  readonly undo: WayBack | null;
  /** The way back of the change before. An Undo takes it, and it counts again when this change fails. */
  readonly before: WayBack | null;
  /** The change whose data does not open and that this Undo replaces. It goes on when the Undo fails. */
  readonly stuck: GoBackRecord | null;
  readonly tries: number;
  readonly retryAt: number | null;
  readonly problem: string | null;
  readonly shapeProblem: string | null;
  /** The hook calls that waited in the data before and left with it. */
  readonly left: number;
  /** null: not looked yet, or the look failed. */
  readonly missing: MissingFiles | null;
}

const UNDO_FAILED = "The Undo did not work. kitshn tries again to open the data of that time.";

/** The app is closed: its data answers nobody, and none of its calls go out. */
const CLOSED: ReadonlySet<GoBackState> = new Set(["closing", "restoring", "checking", "reopening"]);

const encode = (record: GoBackRecord) =>
  new TextEncoder().encode(JSON.stringify(record)).buffer as ArrayBuffer;
const decode = (blob: ArrayBuffer) => JSON.parse(new TextDecoder().decode(blob)) as GoBackRecord;

/** Why the data of this card has no earlier times here, or null. */
export function noEarlierTimes(card: store.Card | null): string | null {
  if (card === null || workloadDriver(card) !== "site") return "Only a Site can go back in time.";
  if (card.placeId !== PLACE_EDGE_ID)
    return "This app keeps its data on a machine. kitshn has no earlier times of it.";
  return hasActiveFeatures(activeConfigOf(card)) ? null : "This Site keeps no data.";
}
/**
 * What a request for this change rests on, or null once it cannot run any more. Any other change of the time gives another
 * answer, also one that failed: whoever said yes before did not know of it.
 */
export function timeRests(sql: SqlStorage, cardId: CardId, change: TimeChange, now: number): string | null {
  if (noEarlierTimes(store.getCard(sql, cardId)) !== null) return null;
  const blob = store.getPluginKv(sql, KIND, cardId);
  const record = blob === null ? null : decode(blob);
  return timeProblem(record, change, now) === null ? String(record?.seq ?? 0) : null;
}

/** Why this change cannot start now, or null. */
function timeProblem(record: GoBackRecord | null, change: TimeChange, now: number): string | null {
  const closed = record !== null && CLOSED.has(record.state);
  if ("undo" in change) {
    if (record?.seq === change.undo && wayBack(record, now) !== null) return null;
    return closed
      ? CHANGES_TIME
      : "There is nothing to undo here any more. Look at the last change of the app and try again.";
  }
  if (closed) return CHANGES_TIME;
  if (change.to > now) return "Choose a time in the past.";
  if (change.to <= now - HISTORY_MS) return "Cloudflare keeps 30 days. Choose a later time.";
  return null;
}

/** What the steps need to know about the app as it is now. */
export interface SiteNow {
  readonly shapes: Extract<GoBackStep, { step: "settle" }>["shapes"];
  readonly indexes: Extract<GoBackStep, { step: "settle" }>["indexes"];
  readonly crons: Extract<GoBackStep, { step: "settle" }>["crons"];
}

export interface GoBackDeps {
  readonly sql: SqlStorage;
  transaction<T>(body: () => T): T;
  readonly now: () => number;
  /** Sends one step to the app. It throws when the app did not answer. */
  send(cardId: CardId, step: GoBackStep): Promise<GoBackReply>;
  /** The settings of the app now, or null when it is not an app on place-edge any more. */
  site(cardId: CardId): SiteNow | null;
  /** The app is open again. Runs in the transaction that writes the record, so History has the result exactly once. */
  ended(cardId: CardId, record: GoBackRecord): void;
  /** Something that people see changed: the state, a problem, or the files that are gone. */
  changed(cardId: CardId, record: GoBackRecord): void;
  /** Plans the alarm for `retryAt`. */
  wake(at: number): Promise<void>;
}

export const timeout = <T>(
  work: Promise<T>,
  ms: number,
  late = new Error("The app did not answer in time."),
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(late), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** The app stays closed for longer than a moment, and nobody knows yet why. */
const isStuck = (record: GoBackRecord) =>
  record.state !== "closing" && CLOSED.has(record.state) && record.tries >= STUCK_TRIES;
/** The reason why the app reopens is for later, when it is open. Until then this counts. */
const problemOf = (record: GoBackRecord) => (isStuck(record) ? "The app does not open yet." : record.problem);

/** The point that Undo returns to now, or null. */
export function wayBack(record: GoBackRecord | null, now: number): WayBack | null {
  if (record === null) return null;
  const way =
    record.state === "open" || (record.state === "checking" && isStuck(record))
      ? record.undo
      : record.state === "failed"
        ? record.before
        : null;
  return way !== null && way.until > now ? way : null;
}

/** What people see of the last change. The bookmarks and what the steps need stay here. */
export function lastChange(
  record: GoBackRecord | null,
  now: number,
  nameOf: (memberId: string) => string,
): SiteLastChange | null {
  if (record === null) return null;
  const way = wayBack(record, now);
  return {
    change: record.seq,
    kind: record.kind,
    state: record.state,
    to: record.to,
    by: nameOf(record.by),
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    undo: way && { at: way.at, until: way.until },
    problem: problemOf(record),
    shapeProblem: record.shapeProblem,
    left: record.left,
    missing: record.missing,
  };
}

export class SiteGoBacks {
  /** Tests that are about something else shorten both. */
  static admissionMs = ADMISSION_MS;
  static retryMs: readonly number[] = RETRY_MS;
  readonly #deps: GoBackDeps;
  /** The apps with an unfinished change, read once per life of the object, so the hot paths cost no row. */
  #busy: Map<string, GoBackRecord> | null = null;
  /** The last change of every app that ever had one. Loaded with `#busy`. */
  readonly #changes = new Map<string, number>();
  readonly #running = new Set<string>();

  constructor(deps: GoBackDeps) {
    this.#deps = deps;
  }

  #unfinished(): Map<string, GoBackRecord> {
    if (this.#busy !== null) return this.#busy;
    this.#busy = new Map();
    for (const { scope_key, blob } of this.#deps.sql
      .exec<{ scope_key: string; blob: ArrayBuffer }>(
        "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
        KIND,
      )
      .toArray())
      this.#remember(scope_key, decode(blob));
    return this.#busy;
  }

  #remember(cardId: string, record: GoBackRecord): void {
    this.#changes.set(cardId, record.seq);
    if (record.retryAt !== null || CLOSED.has(record.state)) this.#unfinished().set(cardId, record);
    else this.#unfinished().delete(cardId);
  }

  read(cardId: string): GoBackRecord | null {
    const busy = this.#unfinished().get(cardId);
    if (busy !== undefined) return busy;
    const blob = store.getPluginKv(this.#deps.sql, KIND, cardId);
    return blob === null ? null : decode(blob);
  }

  /**
   * The app is closed for a change of the time. Memory only. Data that wants to act by itself names the last `change`
   * that it went through. Right after a restore that is an earlier one than this record knows, also when the question
   * arrives after the app opened.
   */
  closed(cardId: string, change?: number): boolean {
    const record = this.#unfinished().get(cardId);
    if (record !== undefined && CLOSED.has(record.state)) return true;
    return change !== undefined && change < (this.#changes.get(cardId) ?? 0);
  }

  /** The apps that are closed now, with the way out that Undo offers. Memory only. */
  waiting(now: number): [cardId: string, wait: SiteWait][] {
    return [...this.#unfinished()].flatMap(([cardId, record]): [string, SiteWait][] => {
      if (!CLOSED.has(record.state)) return [];
      const way = wayBack(record, now);
      return [
        [
          cardId,
          {
            since: record.startedAt,
            to: record.to,
            stuck: isStuck(record),
            undo: way && { change: record.seq, at: way.at },
          },
        ],
      ];
    });
  }

  nextDue(): number | null {
    const due = [...this.#unfinished().values()].flatMap((record) => record.retryAt ?? []);
    return due.length === 0 ? null : Math.min(...due);
  }

  forget(cardId: string): void {
    store.deletePluginKv(this.#deps.sql, KIND, cardId);
    this.#busy?.delete(cardId);
    this.#changes.delete(cardId);
  }

  #write(cardId: string, record: GoBackRecord): void {
    store.putPluginKv(this.#deps.sql, KIND, cardId, encode(record));
    this.#remember(cardId, record);
  }

  /** Why the app cannot change its time now, or null. */
  problem(cardId: string, change: TimeChange, now: number): string | null {
    return timeProblem(this.read(cardId), change, now);
  }

  /** The number of this very change, while it goes on for the same Member. */
  goesOn(cardId: string, change: TimeChange, by: MemberId): number | null {
    const record = this.read(cardId);
    if (record === null || !CLOSED.has(record.state) || record.by !== by) return null;
    const same =
      "undo" in change
        ? record.kind === "undo" && change.undo < record.seq
        : record.kind === "back" && record.to === change.to;
    return same ? record.seq : null;
  }

  /**
   * Writes the wish down in one transaction with `commit`, then `drive`. The app counts as closed only once both are
   * written, so a commit that fails starts nothing.
   */
  start<T>(cardId: string, change: TimeChange, by: MemberId, commit: (record: GoBackRecord) => T): T {
    const now = this.#deps.now();
    const problem = this.problem(cardId, change, now);
    if (problem !== null) throw new PluginError("invalid", problem);
    const last = this.read(cardId);
    const way = wayBack(last, now);
    const record: GoBackRecord = {
      seq: Math.max((last?.seq ?? 0) + 1, now),
      kind: "undo" in change ? "undo" : "back",
      state: "closing",
      to: "undo" in change ? way!.at : change.to,
      by,
      startedAt: now,
      endedAt: null,
      target: null,
      carry: null,
      undo: null,
      before: way,
      stuck: last !== null && CLOSED.has(last.state) ? last : null,
      tries: 0,
      retryAt: now,
      problem: null,
      shapeProblem: null,
      left: 0,
      missing: null,
    };
    const done = this.#deps.transaction(() => {
      store.putPluginKv(this.#deps.sql, KIND, cardId, encode(record));
      return commit(record);
    });
    this.#remember(cardId, record);
    return done;
  }

  /** Takes the due steps of every app. The alarm calls it. */
  async tick(): Promise<void> {
    const now = this.#deps.now();
    const due = [...this.#unfinished()].filter(
      ([, record]) => record.retryAt !== null && record.retryAt <= now,
    );
    await Promise.all(due.map(([cardId]) => this.drive(cardId as CardId)));
  }

  /**
   * Takes steps until the app is open or a step has to wait. Never throws. Another change, such as an Undo, can start
   * during every wait, so the record is read again after each one.
   */
  async drive(cardId: CardId): Promise<void> {
    if (this.#running.has(cardId)) return;
    this.#running.add(cardId);
    try {
      for (;;) {
        const record = this.#unfinished().get(cardId);
        if (record === undefined || record.retryAt === null) return;
        const wait = record.retryAt - this.#deps.now();
        if (wait > LONG_WAIT_MS) {
          await this.#deps.wake(record.retryAt);
          if (this.#unfinished().get(cardId) === record) return;
        } else if (wait > 0) {
          // A short wait keeps the app closed for seconds and not until the next alarm.
          await new Promise((resolve) => setTimeout(resolve, wait));
        } else await this.#step(cardId, record);
      }
    } catch (error) {
      console.error(`v3 site ${cardId}: going back in time stopped; the alarm continues it`, error);
    } finally {
      this.#running.delete(cardId);
    }
  }

  async #step(cardId: CardId, record: GoBackRecord): Promise<void> {
    const { now } = this.#deps;
    const site = this.#deps.site(cardId);
    // Only a closed app has work left when it comes back. An open one can do without the look for its files.
    if (site === null)
      return this.#write(cardId, {
        ...record,
        retryAt: CLOSED.has(record.state) ? now() + ABSENT_MS : null,
      });
    // Until the reply arrives, the alarm knows this step. A restart of this object sends it again.
    const sent = { ...record, tries: record.tries + 1, retryAt: now() + STEP_MS };
    this.#write(cardId, sent);
    await this.#deps.wake(sent.retryAt);
    if (this.#unfinished().get(cardId) !== sent) return;
    let reply: GoBackReply | null = null;
    try {
      reply = await timeout(this.#deps.send(cardId, stepOf(cardId, record, site)), STEP_MS - 5_000);
    } catch (error) {
      // A restore ends the app on purpose, so its first call always lands here.
      if (record.state !== "restoring" || sent.tries > 1)
        console.warn(`v3 site ${cardId}: no answer while ${record.state}`, String(error));
    }
    if (this.#unfinished().get(cardId) !== sent) return;
    const next = after(sent, reply, now(), SiteGoBacks.admissionMs, SiteGoBacks.retryMs);
    this.#deps.transaction(() => {
      store.putPluginKv(this.#deps.sql, KIND, cardId, encode(next));
      if (CLOSED.has(record.state) && !CLOSED.has(next.state)) this.#deps.ended(cardId, next);
    });
    this.#remember(cardId, next);
    if (
      next.state !== record.state ||
      next.missing !== record.missing ||
      problemOf(next) !== problemOf(record)
    )
      this.#deps.changed(cardId, next);
  }
}

function stepOf(cardId: CardId, record: GoBackRecord, site: SiteNow): GoBackStep {
  const { seq } = record;
  switch (record.state) {
    case "closing":
      return {
        step: "close",
        seq,
        to:
          record.kind === "undo"
            ? { bookmark: record.before!.bookmark, out: record.before!.out }
            : { time: record.to },
      };
    case "restoring":
      return { step: "restore", seq, bookmark: record.target! };
    case "checking":
      return {
        step: "settle",
        seq,
        siteId: cardId,
        carry: record.carry!,
        undo: record.undo!.bookmark,
        ...site,
      };
    case "reopening":
      return { step: "reopen", seq, armed: record.undo !== null, settled: record.stuck === null };
    case "open":
    case "undone":
    case "failed":
      return { step: "files", siteId: cardId };
  }
}

/** The next record after one step. `reply` null: no answer came, so nobody knows whether the step happened. */
export function after(
  record: GoBackRecord,
  reply: GoBackReply | null,
  now: number,
  admissionMs = ADMISSION_MS,
  retryMs: readonly number[] = RETRY_MS,
): GoBackRecord {
  const move = (state: GoBackState, change: Partial<GoBackRecord> = {}): GoBackRecord => ({
    ...record,
    state,
    tries: 0,
    retryAt: now,
    ...change,
  });
  const again: GoBackRecord = {
    ...record,
    retryAt: now + retryMs[Math.min(record.tries, retryMs.length) - 1]!,
  };
  switch (record.state) {
    case "closing":
      if (reply?.step === "closed") {
        const { undo, out, target, carry } = reply.plan;
        return move("restoring", {
          target,
          carry,
          // Counted from the start, because the point of the bookmark is never earlier than that.
          undo: { bookmark: undo, out, at: now, until: record.startedAt + HISTORY_MS },
          retryAt: Math.max(now, record.startedAt + admissionMs),
        });
      }
      if (reply?.step === "problem" && record.stuck === null)
        return ended(record, "failed", now, { problem: reply.problem });
      // Nothing can have changed yet: give the app back instead of keeping it closed.
      return reply?.step === "problem" || record.tries >= CLOSE_TRIES
        ? move("reopening", { problem: "The app did not answer." })
        : again;
    case "restoring":
      if (reply?.step === "restored") return move("checking", { stuck: null });
      if (reply?.step === "problem") return move("reopening", { problem: reply.problem });
      // The restore can be under way, so the app stays closed until it says which data it holds.
      return again;
    case "checking":
      if (reply?.step === "settled")
        return ended(record, record.kind === "undo" ? "undone" : "open", now, {
          shapeProblem: reply.shapeProblem,
          left: reply.left,
          problem: null,
          // One more step looks for files that are gone. The app is open already.
          tries: 0,
          retryAt: now,
        });
      return again;
    case "reopening":
      if (reply?.step === "restored") return move("checking", { problem: null, stuck: null });
      if (reply?.step === "reopened" || reply?.step === "problem")
        return record.stuck === null
          ? ended(record, "failed", now, {})
          : // The app knows the number of the Undo by now, so the change before goes on under that one.
            { ...record.stuck, seq: record.seq, tries: 0, retryAt: now, problem: UNDO_FAILED };
      return again;
    case "open":
    case "undone":
    case "failed":
      if (reply?.step === "files") return { ...record, missing: reply.missing, retryAt: null };
      return record.tries >= FILE_TRIES ? { ...record, retryAt: null } : again;
  }
}

/** The app is open. What only the steps needed goes. */
const ended = (
  record: GoBackRecord,
  state: "open" | "undone" | "failed",
  now: number,
  change: Partial<GoBackRecord>,
): GoBackRecord => ({
  ...record,
  state,
  endedAt: now,
  target: null,
  carry: null,
  retryAt: null,
  ...(state === "failed" ? { undo: null } : { before: null }),
  ...change,
});
