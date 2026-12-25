import { expect, it } from "vitest";
import { scheduleWords } from "./schedule-words.ts";

it.each([
  ["0 3 * * *", "every day at 03:00 UTC"],
  ["30 14 * * 0", "every Sunday at 14:30 UTC"],
  ["5 * * * *", "every hour, 5 minutes past it"],
  ["*/5 * * * *", "on the schedule */5 * * * * (UTC)"],
  ["0 3 1 * *", "on the schedule 0 3 1 * * (UTC)"],
  ["0 3 * * 1-5", "on the schedule 0 3 * * 1-5 (UTC)"],
  ["0 */8 * * *", "on the schedule 0 */8 * * * (UTC)"],
])("%s comes %s", (cron, words) => expect(scheduleWords(cron)).toBe(words));
