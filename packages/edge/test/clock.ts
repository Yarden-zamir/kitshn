import { vi } from "vitest";

/**
 * A clock for one test: it goes on as the computer does, and jumps on with `passes`. `start`: where it begins, by the time
 * of the computer. It never goes back. A computer can set its clock back by some milliseconds, and an alarm that is due
 * then comes too early: it runs in vain and once more, so a test sees one run too many, or stops one run too soon.
 * `vi.restoreAllMocks()` ends it.
 */
export function testClock(start: (now: number) => number = (now) => now) {
  const computer = Date.now.bind(Date);
  let last = computer();
  let time = start(last);
  vi.spyOn(Date, "now").mockImplementation(() => {
    const now = computer();
    // Only what is new counts, or a clock that goes to and fro would drive this one on each time.
    time += Math.max(0, now - last);
    last = Math.max(last, now);
    return time;
  });
  return { passes: (ms: number) => void (time += ms) };
}
