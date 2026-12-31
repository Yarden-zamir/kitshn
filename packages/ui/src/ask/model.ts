// What the page of a request says about time and about the run that asked.

/** The workflow run that waits for an approval (`runView` of packages/edge/src/v3/kernel/run-restarts.ts). */
export interface WaitingRun {
  readonly state: "starts" | "started" | "waits" | "retries" | "failed" | "byHand";
  /** Why kitshn could not start it again. */
  readonly why: string | null;
  readonly url: string;
}
/** In the other states, nobody has to do anything on GitHub. */
export const runNeedsYou = ({ state }: WaitingRun) => ["retries", "failed", "byHand"].includes(state);

const DAY = 24 * 60 * 60_000;
/** `mm:ss`, `h:mm:ss` from one hour, and `3 days` from one day. */
export function countdown(ms: number): string {
  if (ms >= DAY) {
    const days = Math.round(ms / DAY);
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}
