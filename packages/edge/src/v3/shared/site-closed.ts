/** Every call of an app that goes back in time fails with this text. An error keeps only its text across an RPC. */
export const SITE_CLOSED = "kitshn-site-closed";

/** A Site that moves to a machine, or is there, takes no change here. Its reads go on. */
export const SITE_MOVES = `${SITE_CLOSED}-moves`;
export const MOVES_NOW = "The app moves to a machine, so nothing was saved. Try again in a moment.";
export const isSiteMoving = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(SITE_MOVES);

/** The app refused the call before it read or wrote anything. */
export const isSiteClosed = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(SITE_CLOSED);

/**
 * The Worker acts on an answer of the kernel for 5 seconds (`HOST_TTL_MS`), and its call can take a moment to arrive.
 * A restore waits for the last one, because the app itself cannot tell that its restored data is old.
 */
export const ADMISSION_MS = 8_000;
