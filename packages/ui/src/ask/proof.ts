// The passkey on a consent page. The whole page goes to the login and comes back, so it keeps the choice of the person
// in this tab for five minutes, and only for the review that they saw.
import { isPasskeyRefusal, OpTransportError, PASSKEY_START_PATH, type PluginOpResult } from "../lib/op.ts";

const KEY = "kitshn.client.passkey";
const KEEP_MS = 300_000;

/** `seen`: what the person saw, without the return address, which can hold private OAuth data. */
export function startProof(way: "client" | "oauth", id: string, seen: string, action: unknown): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ seen, action, until: Date.now() + KEEP_MS }));
  } catch {
    throw new Error("Allow storage in this tab to confirm with a passkey.");
  }
  location.assign(`${PASSKEY_START_PATH}?${way}=${encodeURIComponent(id)}`);
}

/** The choice from before the login, once. null: there is none, it is too old, or the review reads differently now. */
export function takeProof(seen: string): unknown {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    sessionStorage.removeItem(KEY);
    const saved = JSON.parse(raw) as { seen: string; action: unknown; until: number };
    return saved.seen === seen && saved.until > Date.now() ? saved.action : null;
  } catch {
    return null;
  }
}

/**
 * Sends a change, with the passkey if it needs one. `leave` takes the page to the login; then the answer is null.
 * `resumed`: the page is back from there, so a second refusal ends it and never loops.
 */
export async function sendProved<R extends PluginOpResult>(
  send: (passkey: boolean) => Promise<R>,
  start: { readonly passkey: boolean; readonly resumed: boolean },
  leave: () => void,
): Promise<R | null> {
  const { resumed } = start;
  let passkey = resumed || start.passkey;
  try {
    let result = await send(passkey);
    if (!passkey && isPasskeyRefusal(result)) {
      passkey = true;
      result = await send(true);
    }
    if (resumed || !isPasskeyRefusal(result)) return result;
  } catch (error) {
    // With no popup listener, a call reports a redirect to Access as a 401.
    if (!passkey || !(error instanceof OpTransportError) || error.status !== 401) throw error;
    if (resumed) throw new Error("Passkey confirmation did not finish. Try again.");
  }
  leave();
  return null;
}
