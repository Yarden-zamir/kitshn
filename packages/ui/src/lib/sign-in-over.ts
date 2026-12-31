// A sign-in at Cloudflare that somebody signed out here. kitshn never takes it again, and Cloudflare hands it out until
// it runs out. So a new try with it cannot work, and only a sign-out there brings a new one.
import { ACCESS_LOGOUT_PATH, SIGN_IN_HEADER } from "@kitshn/core/client";

const LEFT_KEY = "kitshn:sign-in-again";
let ended = false;

function kept<T>(read: (store: Storage) => T): T | null {
  try {
    return read(sessionStorage);
  } catch {
    // Without storage the page cannot tell that it was there already. It goes there only from a press, so nothing loops.
    return null;
  }
}

/** Every answer of kitshn passes here. */
export function noteSignIn({ headers, ok }: Response): void {
  if (headers?.get(SIGN_IN_HEADER) === "ended") ended = true;
  else if (ok) {
    ended = false;
    kept((store) => store.removeItem(LEFT_KEY));
  }
}

/** `leave`: a sign-in needs a sign-out at Cloudflare first. `stuck`: this tab did that, and kitshn still says no. */
export const signInOver = (): "leave" | "stuck" | null =>
  !ended ? null : kept((store) => store.getItem(LEFT_KEY)) ? "stuck" : "leave";

/** Only from a press, because it signs the person out of more than kitshn. It names no more than the path of the page. */
export function leaveForSignIn(): void {
  kept((store) => store.setItem(LEFT_KEY, "1"));
  const back = location.origin + location.pathname;
  location.assign(`${ACCESS_LOGOUT_PATH}?returnTo=${encodeURIComponent(back)}`);
}

export const ALSO_ENDS = "Signing in again also signs you out of other apps behind Cloudflare Access.";
export const STUCK = "kitshn still refuses this sign-in. Wait a minute, then reload this page.";

/** For tests: a fresh page. */
export const resetSignIn = () => {
  ended = false;
};
