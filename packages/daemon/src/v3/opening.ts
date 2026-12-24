// The first seconds of a daemon. After a start it knows nothing yet: kitshn has to send the policy, and a plugin has to
// name its address again. A request that comes then waits, because a refusal would read like a lost right (K-601).

/** How long the opening lasts. A daemon without kitshn answers as usual after it. */
export const OPENING_MS = 10_000;
/** A machine without kitshn must not collect connections. One more gets the usual answer at once. */
const MAX_WAITING = 256;
const LOOK_MS = 50;

export type Until = (ready: () => boolean) => Promise<void>;

/** `until` ends when `ready` says so, or with the opening. The caller then decides as always, so waiting admits nobody. */
export function opening(ms = OPENING_MS): Until {
  const end = performance.now() + ms;
  let waiting = 0;
  return async (ready) => {
    if (waiting >= MAX_WAITING) return;
    waiting += 1;
    try {
      while (!ready() && performance.now() < end) await Bun.sleep(LOOK_MS);
    } finally {
      waiting -= 1;
    }
  };
}
