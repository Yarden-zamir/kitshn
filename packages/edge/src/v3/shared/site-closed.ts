/** Every call of an app that goes back in time fails with this text. An error keeps only its text across an RPC. */
export const SITE_CLOSED = "kitshn-site-closed";

/** The app refused the call before it read or wrote anything. */
export const isSiteClosed = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(SITE_CLOSED);
