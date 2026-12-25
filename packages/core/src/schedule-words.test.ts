import { expect, it } from "vitest";
import { nextPlainTime, scheduleWords } from "./schedule-words.ts";

it.each([
  ["0 3 * * *", "every day at 03:00 UTC"],
  ["30 14 * * 0", "every Sunday at 14:30 UTC"],
  ["5 * * * *", "on the schedule 5 * * * * (UTC)"],
  ["*/5 * * * *", "on the schedule */5 * * * * (UTC)"],
  ["0 3 1 * *", "on the schedule 0 3 1 * * (UTC)"],
  ["0 3 * * 1-5", "on the schedule 0 3 * * 1-5 (UTC)"],
  ["0 */8 * * *", "on the schedule 0 */8 * * * (UTC)"],
])("%s comes %s", (cron, words) => expect(scheduleWords(cron)).toBe(words));

it.each([
  ["0 3 * * *", "2026-12-25T02:59:00Z", "2026-12-25T03:00:00Z"],
  ["0 3 * * *", "2026-12-25T03:00:00Z", "2026-12-26T03:00:00Z"],
  ["30 14 * * 7", "2026-12-25T10:00:00Z", "2026-12-27T14:30:00Z"],
])("%s after %s is %s", (cron, now, next) =>
  expect(nextPlainTime(cron, Date.parse(now))).toBe(Date.parse(next)),
);

it("names no time for a cron that it does not say in words", () => {
  expect(nextPlainTime("*/5 * * * *", 0)).toBeNull();
});
