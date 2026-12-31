import { whenVisible, type VisibleWork } from "./visible.ts";

/** How long a tab waits before each new try of something that it needs. After the last one, a person has to ask for it. */
export const TRY_AGAIN_MS = [2_000, 10_000, 60_000] as const;
/** Everybody behind the same bad connection fails at the same moment, so each waits up to this much longer. */
const SPREAD = 0.2;

/** Tries again after a failure, a few times. It counts until `worked`. */
export class TryAgain {
  private tried = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private work: VisibleWork | undefined;

  /**
   * Plans the next try, in place of one that still waits. A hidden tab tries once somebody looks at it, or at once with
   * `anyway`. false: no try is left.
   */
  failed(again: () => void, anyway?: () => boolean): boolean {
    this.stop();
    const wait = TRY_AGAIN_MS[this.tried];
    if (wait === undefined) return false;
    const work = whenVisible(again, anyway);
    this.work = work;
    this.timer = setTimeout(
      () => {
        this.tried += 1;
        work.run();
      },
      wait * (1 + Math.random() * SPREAD),
    );
    return true;
  }
  worked(): void {
    this.stop();
    this.tried = 0;
  }
  stop(): void {
    clearTimeout(this.timer);
    this.work?.cancel();
  }
}
