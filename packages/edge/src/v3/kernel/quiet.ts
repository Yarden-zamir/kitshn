// The quiet time of notifications (`notifications/quiet`): the same thing, such as one machine that is offline, rings a
// person once in a while. What happens meanwhile is counted, and the next push says it. Health and the map never wait.
import { Option, Schema } from "effect";
import type { MemberId } from "@kitshn/core";
import { QUIET_DEFAULT_HOURS, QUIET_HOURS } from "@kitshn/core";
import * as store from "../db/store.ts";
import type { PushBatch } from "./parity.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** The things of one person that kitshn counts at most. Without one, it only rings once more. */
const THINGS_MAX = 200;
const STATE_KEY = "notify_quiet";
const hoursKey = (viewer: MemberId) => `notify_quiet_hours:${viewer}` as const;

const Entry = Schema.Struct({
  /** When it rang last, and the end of the quiet time from then. */
  at: Schema.Number,
  until: Schema.Number,
  /** How often it happened since `at`, with the time that rang. */
  times: Schema.Number,
  /** How bad it was. Something worse rings at once. */
  rank: Schema.Number,
  /** kitshn looked at the end of the quiet time, so nothing rings until it happens again. */
  done: Schema.optionalKey(Schema.Literal(true)),
  /** The Job that failed last. */
  job: Schema.optionalKey(Schema.String),
});
type Entry = typeof Entry.Type;
const State = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Record(Schema.String, Entry)));
const decode = Schema.decodeUnknownOption(State);
/** A row that nobody can read holds nothing back. */
const read = (sql: SqlStorage): Readonly<Record<string, Readonly<Record<string, Entry>>>> => {
  const raw = store.getMeta(sql, STATE_KEY);
  return raw === null ? {} : Option.getOrElse(decode(raw), () => ({}));
};

/** After how many hours the same thing rings this person again. 0: each time. */
export function quietHours(sql: SqlStorage, viewer: MemberId): number {
  const stored = Number(store.getMeta(sql, hoursKey(viewer)) ?? NaN);
  return QUIET_HOURS.find((hours) => hours === stored) ?? QUIET_DEFAULT_HOURS;
}

/** How often something happened, and since when. */
export interface Told {
  readonly times: number;
  readonly since: number;
}
export interface Thing {
  readonly viewer: MemberId;
  readonly about: string;
  readonly job?: string;
}

/** Reads the state once and writes it once (`save`). Nothing may wait in between. */
export class Quiet {
  readonly #sql: SqlStorage;
  readonly #now: number;
  readonly #state: Map<string, Map<string, Entry>>;
  #changed = false;

  constructor(sql: SqlStorage, now: number) {
    this.#sql = sql;
    this.#now = now;
    this.#state = new Map(
      Object.entries(read(sql)).map(([viewer, things]) => [viewer, new Map(Object.entries(things))]),
    );
  }

  #put(viewer: MemberId, about: string, entry: Entry) {
    const things = this.#state.get(viewer) ?? new Map<string, Entry>();
    // The newest last, so the oldest go first.
    things.delete(about);
    things.set(about, entry);
    this.#state.set(viewer, things);
    this.#changed = true;
  }

  /** It happened. null: it stays quiet for this person. */
  happened({ viewer, about, job }: Thing, rank = 0): Told | null {
    const now = this.#now;
    const quiet = quietHours(this.#sql, viewer) * HOUR;
    if (quiet === 0) return { times: 1, since: now };
    const last = this.#state.get(viewer)?.get(about);
    const more = job === undefined ? {} : { job };
    if (last !== undefined && now < last.until && rank <= last.rank) {
      const { done: _, ...rest } = last;
      this.#put(viewer, about, { ...rest, ...more, times: last.times + 1 });
      return null;
    }
    this.#put(viewer, about, { at: now, until: now + quiet, times: 1, rank, ...more });
    const counts = last !== undefined && now < last.until + DAY;
    return counts ? { times: last.times + 1, since: last.at } : { times: 1, since: now };
  }

  /** The things whose quiet time ended, and that nobody looked at since. */
  ended(): readonly Thing[] {
    return [...this.#state].flatMap(([viewer, things]) =>
      [...things].flatMap(([about, { until, done, job }]) =>
        done || until > this.#now
          ? []
          : [{ viewer: viewer as MemberId, about, ...(job === undefined ? {} : { job }) }],
      ),
    );
  }

  /** It is still bad, so it rings once more, and then not until it happens again. */
  still({ viewer, about }: Thing): Told {
    const { at, times, rank } = this.#state.get(viewer)!.get(about)!;
    const until = this.#now + quietHours(this.#sql, viewer) * HOUR;
    this.#put(viewer, about, { at: this.#now, until, times: 0, rank, done: true });
    return { times, since: at };
  }

  /** It is good again. A count that nobody heard of waits for the next push, for a day. */
  good({ viewer, about }: Thing): void {
    const entry = this.#state.get(viewer)!.get(about)!;
    if (entry.times > 1) this.#put(viewer, about, { ...entry, done: true });
    else this.#state.get(viewer)!.delete(about);
    this.#changed = true;
  }

  /** The new time counts from the last ring. */
  setHours(viewer: MemberId, hours: number): void {
    store.putMeta(this.#sql, hoursKey(viewer), String(hours));
    const things = this.#state.get(viewer);
    if (things === undefined) return;
    this.#changed = true;
    if (hours === 0) this.#state.delete(viewer);
    else for (const [about, entry] of things) things.set(about, { ...entry, until: entry.at + hours * HOUR });
  }

  /** Whether anything changed. */
  save(): boolean {
    if (!this.#changed) return false;
    this.#changed = false;
    const kept = [...this.#state].flatMap(([viewer, things]) => {
      const left = [...things].filter(([, { until, done }]) => !done || this.#now < until + DAY);
      return left.length === 0 ? [] : [[viewer, Object.fromEntries(left.slice(-THINGS_MAX))] as const];
    });
    if (kept.length === 0) store.deleteMeta(this.#sql, STATE_KEY);
    else store.putMeta(this.#sql, STATE_KEY, JSON.stringify(Object.fromEntries(kept)));
    return true;
  }
}

/** When the next quiet time ends that somebody has to look at; null for none. */
export function nextQuietEnd(sql: SqlStorage): number | null {
  const ends = Object.values(read(sql)).flatMap((things) =>
    Object.values(things).flatMap(({ until, done }) => (done ? [] : [until])),
  );
  return ends.length === 0 ? null : Math.min(...ends);
}

/** `4 times in 5 hours`, or nothing for the first time. A phone knows its own clock, and the Worker does not. */
export function timesSaid({ times, since }: Told, now: number): string {
  if (times < 2) return "";
  const minutes = Math.max(1, Math.round((now - since) / 60_000));
  const [count, unit] = minutes < 90 ? [minutes, "minute"] : [Math.round(minutes / 60), "hour"];
  return `${times} times in ${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** The pushes of one thing to the people of `batch` whom it rings now. `again`: its title when they heard of it before. */
export function ringing(
  batch: PushBatch,
  now: number,
  told: (viewer: MemberId) => Told | null,
  again: string = batch.message.title,
): PushBatch[] {
  const viewers = [...new Set(batch.targets.map(({ viewer }) => viewer))];
  return viewers.flatMap((viewer) => {
    const said = told(viewer);
    if (said === null) return [];
    return [
      {
        targets: batch.targets.filter((target) => target.viewer === viewer),
        message: {
          ...batch.message,
          title: said.times > 1 ? again : batch.message.title,
          body: [timesSaid(said, now), batch.message.body].filter((part) => part !== "").join(". "),
          renotify: true,
        },
      },
    ];
  });
}
