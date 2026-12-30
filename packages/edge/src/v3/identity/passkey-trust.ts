// From when a login of the passkey application proves a passkey. While the Cloudflare account lets a sign-in provider stand
// in for it, no login does, and one from that time never does later. kitshn looks only now and then, so the row outlasts
// a sleep: `now` while it is so, else the end of the first look that found it off again.
import { getMeta, putMeta } from "../db/store.ts";

export const PASSKEY_TRUST_KEY = "passkey-trust";
/** A time in ms. 0: always. Infinity: no login counts now. */
export function passkeyTrustedFrom(sql: SqlStorage): number {
  const value = getMeta(sql, PASSKEY_TRUST_KEY);
  return value === null ? 0 : value === "now" ? Infinity : Number(value);
}
/** What one look at the account found. It writes only when that changes something. */
export function notePasskeyTrust(sql: SqlStorage, provider: boolean, now: number): void {
  const never = passkeyTrustedFrom(sql) === Infinity;
  if (provider !== never) putMeta(sql, PASSKEY_TRUST_KEY, provider ? "now" : String(now));
}
/** What an owner does while no login counts. */
export const PROVIDER_STANDS_IN =
  'Cloudflare can take the second step of a sign-in provider in place of the passkey, so kitshn takes no passkey now. In Cloudflare Zero Trust, turn off "Use identity provider MFA" under Access controls, Access settings, Allow multi-factor authentication (MFA).';
