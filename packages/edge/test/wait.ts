/** Together 15 seconds, below the time limit of a test (vitest.config.ts), so a failure says what did not come. */
const TRIES = 1500;
const STEP_MS = 10;

/**
 * Waits until `look` finds something, and hands it back. A slow computer needs seconds for what takes a moment on others,
 * so no test has a limit of its own. It counts its steps and takes `scheduler`, because a test can hold `Date` and the
 * timers still.
 */
export async function until<T>(look: () => T | Promise<T>, what = "the next step") {
  for (let tries = 0; tries < TRIES; tries++) {
    const found = await look();
    if (found) return found;
    await scheduler.wait(STEP_MS);
  }
  throw new Error(`timed out waiting for ${what}`);
}
