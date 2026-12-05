// Section 20: the public addresses of this machine, which the `ports` plugin reports for its port cards.
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** The 8 groups of an IPv6 address, or null. Embedded IPv4 forms are not taken. */
function ipv6Groups(text: string): Array<number> | null {
  if (!/^[0-9a-f:]+$/i.test(text) || text.length > 39) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const part = (value: string) => (value === "" ? [] : value.split(":"));
  const head = part(halves[0] ?? "");
  const tail = halves.length === 2 ? part(halves[1] ?? "") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

/**
 * K-2005: the address that a door opens for a seen address, or why kitshn refuses it. IPv4 opens one address;
 * IPv6 opens its `/64`, because one home gets a `/64` and its devices change their address inside it. A private,
 * shared, loopback or link-local address is refused: no player on the internet comes from there.
 */
export function doorAddress(seen: string): { address: string; family: 4 | 6 } | { error: string } {
  const text = seen.trim().toLowerCase();
  const v4 = IPV4.exec(text);
  if (v4) {
    const parts = v4.slice(1, 5).map(Number);
    if (parts.some((part) => part > 255)) return { error: `${seen} is no IPv4 address.` };
    const [a = 0, b = 0] = parts;
    const unusable =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
    if (unusable) return { error: `${seen} is a private or special address, which no player comes from.` };
    return { address: parts.join("."), family: 4 };
  }
  const groups = ipv6Groups(text);
  if (!groups) return { error: `${seen} is no IP address.` };
  const [first = 0] = groups;
  // Only global unicast (2000::/3) reaches a port card from the internet.
  if (first < 0x2000 || first > 0x3fff)
    return { error: `${seen} is a private or special address, which no player comes from.` };
  const prefix = groups.slice(0, 4).map((group) => group.toString(16));
  return { address: `${prefix.join(":")}::/64`, family: 6 };
}

/** K-2003: the public IPv4 address that root declared for a cloud machine whose provider translates the address. */
export const DECLARED_ADDRESS_PATH = "/usr/local/lib/kitshn/public-address";

/** K-2003: the public addresses on this machine's interfaces. A machine behind NAT has none. */
export function publicAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
  declared: string | null = declaredAddress(),
): {
  readonly v4: string | null;
  readonly v6: string | null;
} {
  let v4: string | null = null;
  let v6: string | null = null;
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const door = doorAddress(entry.address);
      if ("error" in door) continue;
      if (door.family === 4) v4 ??= entry.address;
      // A temporary (privacy) address changes; the scope id 0 skips link-local, which doorAddress refuses anyway.
      else v6 ??= entry.address;
    }
  }
  if (v4 === null && declared !== null) v4 = declared;
  return { v4, v6 };
}

/** K-2003: the declared public address, or null. */
export function declaredAddress(file = DECLARED_ADDRESS_PATH): string | null {
  try {
    const text = readFileSync(file, "utf8").trim();
    const door = doorAddress(text);
    return "error" in door || door.family !== 4 ? null : text;
  } catch {
    return null;
  }
}
