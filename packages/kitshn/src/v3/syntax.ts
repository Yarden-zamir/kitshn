// Shared argument formats. Reading these rules does not load a recipe or a credential store.
import { usage } from "../cli-error.ts";

export const INTENT_CONFLICT = "Give the approval reason once, with --intent or _intent in the tool input.";

/** A plugin kind: the same rule as the plugin registry of the Worker. */
export const PLUGIN_KIND = /^[a-z][a-z0-9-]{0,63}$/;
/** How long a suggested Wire lasts, such as `15m`, `1h` or `7d`. */
export const EXPIRES_IN = /^([1-9][0-9]{0,3})([mhd])$/;
/** The milliseconds of an `expiresIn`. */
export function expiresInMs(text: string): number {
  const match = EXPIRES_IN.exec(text);
  if (match === null) throw new Error("Use a duration such as 15m, 1h or 7d.");
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
  return Number(match[1]) * unit;
}

/** The longest --ttl: a timer cannot wait longer than about 24 days, and a share is meant to be short. */
const MAX_TTL_MS = 7 * 86_400_000;
export function shareTtlOf(ttlText: string) {
  let ttl: number;
  try {
    ttl = expiresInMs(ttlText);
  } catch {
    return usage("--ttl takes a duration such as 15m, 1h or 7d.");
  }
  if (ttl > MAX_TTL_MS) return usage("--ttl takes at most 7d.");
  return ttl;
}

export const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;

/** A single letter before a colon names a Windows drive. */
export function remoteEndpoint(arg: string) {
  const colon = arg.indexOf(":");
  const target = colon > 1 ? arg.slice(0, colon) : "";
  return target !== "" && !target.includes("/") && !target.includes("\\") ? target : null;
}
