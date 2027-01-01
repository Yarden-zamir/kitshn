// `--until`: when access ends. The machine of the caller turns a day such as `friday` into one exact time, and that time
// and its zone go with the request, so that the caller, the approver and the kernel all read the same date.
import { usage } from "../cli-error.ts";

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const HOURS: Readonly<Record<string, number>> = { h: 1, d: 24, w: 168 };
const EXACT =
  /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const DATE = /^\d{4}-\d\d-\d\d$/;

/** The next `day` here that is not over yet at `now`, at the given time or at its last second. */
function nextDay(day: number, time: readonly [number, number] | null, now: number): number {
  const today = new Date(now);
  const [hour, minute] = time ?? [23, 59];
  const at = (days: number) =>
    new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() + days,
      hour,
      minute,
      time ? 0 : 59,
    ).getTime();
  const days = (day - today.getDay() + 7) % 7;
  return at(days) > now ? at(days) : at(days + 7);
}

export function endTime(typed: string, now: number): number {
  const value = typed.trim();
  const text = value.toLowerCase();
  const span = /^([1-9]\d{0,3})([hdw])$/.exec(text);
  if (span) return Math.floor((now + Number(span[1]) * HOURS[span[2]!]! * 3_600_000) / 1000) * 1000;
  const named = /^([a-z]+)(?: +([01]?\d|2[0-3]):([0-5]\d))?$/.exec(text);
  const day = named ? DAYS.findIndex((each) => each === named[1] || each.slice(0, 3) === named[1]) : -1;
  if (day >= 0) return nextDay(day, named![2] ? [Number(named![2]), Number(named![3])] : null, now);
  // Without a zone this is the time here.
  const time = Date.parse(DATE.test(value) ? `${value}T23:59:59` : value);
  // Date.parse accepts invalid calendar dates and silently rolls them into the next month.
  if (
    !(EXACT.test(value) || DATE.test(value)) ||
    !Number.isFinite(time) ||
    time <= now ||
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    return usage(
      'Use a future --until time: 3d, friday, "friday 18:00", a date such as 2035-01-01, or an exact time with a time zone, such as 2035-01-01T12:00Z.',
    );
  return time;
}

/** What to change in a command before it runs again: later, `3d` or `friday` may mean another time. null: nothing. */
export const exactUntil = (typed: string | undefined, endsAt: number | null): string | null =>
  typed === undefined || endsAt === null || EXACT.test(typed.trim()) || DATE.test(typed.trim())
    ? null
    : `with --until ${new Date(endsAt).toISOString()} instead of --until ${JSON.stringify(typed)}`;

/** After a share: the same words later mean another time, and so a second share. */
export const againHint = (typed: string | undefined, endsAt: number | null): string | null => {
  const change = exactUntil(typed, endsAt);
  return change && `To run this again without a second share, run the same command ${change}.`;
};

/** After an Ask, only the exact call fits its approval. */
export const repeatHint = (typed: string | undefined, endsAt: number | null): string | null => {
  const change = exactUntil(typed, endsAt);
  return change && `After the approval, run the same command ${change}, so that it asks for the same end.`;
};
