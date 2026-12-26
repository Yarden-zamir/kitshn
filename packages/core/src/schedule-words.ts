const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAY_MS = 24 * 60 * 60 * 1000;
const two = (part: number) => String(part).padStart(2, "0");

/** A cron with one time a day, on each day or on one of the week. Null for any other. */
function plain(cron: string): { minute: number; hour: number; weekday: number | null } | null {
  const [minute = "", hour = "", day, month, weekday = ""] = cron.trim().split(/\s+/);
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || day !== "*" || month !== "*") return null;
  if (weekday !== "*" && !/^[0-7]$/.test(weekday)) return null;
  return {
    minute: Number(minute),
    hour: Number(hour),
    weekday: weekday === "*" ? null : Number(weekday) % 7,
  };
}

/** When a cron in UTC comes, in words where it is a plain one, such as `every day at 03:00 UTC`. */
export function scheduleWords(cron: string): string {
  const at = plain(cron);
  if (at === null) return `on the schedule ${cron} (UTC)`;
  return `every ${at.weekday === null ? "day" : DAYS[at.weekday]} at ${two(at.hour)}:${two(at.minute)} UTC`;
}

/** The next time of a plain cron after `now`, for a reader who lives in another time zone. Null for any other cron. */
export function nextPlainTime(cron: string, now: number): number | null {
  const at = plain(cron);
  if (at === null) return null;
  let next = new Date(now).setUTCHours(at.hour, at.minute, 0, 0);
  while (next <= now || (at.weekday !== null && new Date(next).getUTCDay() !== at.weekday)) next += DAY_MS;
  return next;
}
