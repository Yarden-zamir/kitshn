/** Below the time limit of a test (vitest.config.ts), so a failure says what did not come. */
const LIMIT_MS = 15_000;

/**
 * Waits until `look` finds something, and hands it back. A slow computer needs seconds for what takes a moment on others,
 * so no test has a limit of its own. The clock is the one of the computer: a test can have moved `Date`.
 */
export async function until<T>(look: () => T | Promise<T>, what = "the next step") {
  const end = performance.now() + LIMIT_MS;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
