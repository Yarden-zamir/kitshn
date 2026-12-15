// Shared argument formats. Reading these rules does not load a recipe or a credential store.
import { DROP_MAX_TTL_SECONDS, DROP_MIN_TTL_SECONDS } from "../beam.ts";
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

const MIN_TTL_SECONDS = 5;
const MAX_TTL_SECONDS = 900;
/** `--ttl` in seconds: `30s`, `2m` or `15m`. */
export function ttlSecondsOf(text: string): number {
  const notDuration = () => usage("--ttl takes a duration such as 30s, 2m or 15m.");
  let seconds: number;
  if (text.endsWith("s")) {
    const digits = text.slice(0, -1);
    if (digits === "" || ![...digits].every((char) => char >= "0" && char <= "9")) return notDuration();
    seconds = Number(digits);
  } else {
    try {
      seconds = expiresInMs(text) / 1000;
    } catch {
      return notDuration();
    }
  }
  if (!Number.isInteger(seconds) || seconds < MIN_TTL_SECONDS || seconds > MAX_TTL_SECONDS)
    return usage(`--ttl takes whole seconds from ${MIN_TTL_SECONDS}s to ${MAX_TTL_SECONDS / 60}m.`);
  return seconds;
}

/** `--ttl` of an offline drop in seconds: `1h` to `14d`. */
export function dropTtlOf(text: string): number {
  let ms: number;
  try {
    ms = expiresInMs(text);
  } catch {
    return usage("--ttl takes a duration such as 1h, 2d or 7d.");
  }
  const seconds = ms / 1000;
  if (seconds < DROP_MIN_TTL_SECONDS || seconds > DROP_MAX_TTL_SECONDS)
    return usage("--ttl of send --offline takes 1h to 14d.");
  return seconds;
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
