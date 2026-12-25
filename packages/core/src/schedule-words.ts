const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const two = (part: string) => part.padStart(2, "0");
/** When a cron in UTC comes, in words where it is a plain one, such as `every day at 03:00 UTC`. */
export function scheduleWords(cron: string): string {
  const [minute = "", hour = "", day, month, weekday = ""] = cron.trim().split(/\s+/);
  if (!/^\d+$/.test(minute) || day !== "*" || month !== "*") return `on the schedule ${cron} (UTC)`;
  if (hour === "*" && weekday === "*") return `every hour, ${Number(minute)} minutes past it`;
  if (!/^\d+$/.test(hour)) return `on the schedule ${cron} (UTC)`;
  const at = `at ${two(hour)}:${two(minute)} UTC`;
  if (weekday === "*") return `every day ${at}`;
  return /^[0-7]$/.test(weekday) ? `every ${DAYS[Number(weekday)]} ${at}` : `on the schedule ${cron} (UTC)`;
}
