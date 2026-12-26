import type { RequestView, RequestResponse } from "@kitshn/core/client";

export interface Account {
  id: string;
  version: string;
  origin: string;
  email: string;
  installation: string;
  member: string;
  fingerprint: string | null;
  expiresAt: number;
}
type Entry = { id: string; label: string; expiresAt: number | null };
/** What the person reads before they sign a login out, or stop trusting a device. */
export interface Question extends Pick<NonNullable<RequestView["login"]>, "ports" | "apps" | "sites"> {
  /** The names of all other logins that end, the chosen one first. */
  logins: string[];
  /** One of them uses the same Cloudflare sign-in as this login, so this one ends too. */
  shared: boolean;
  /** kitshn asks again if this is not the right question any more. */
  seen: string;
}
export interface Snapshot {
  account: Account;
  requests: RequestView[];
  sessions: Entry[];
  devices: Entry[];
  bound: string | null;
  /** What the last action did, in the words of kitshn. */
  notice?: string;
  /** What `revoking` asks, or `revoke` because it changed. An older kitshn has none. */
  question?: Question;
}
export type Kind = "sessions" | "devices";
export type Action =
  | { type: "refresh" | "reconnect" | "signOut" | "prepare" | "cancelKey" }
  | { type: "bind" | "enroll"; fingerprint: string }
  | { type: "disown"; request: string }
  | { type: "revoking"; kind: Kind; target: string }
  | { type: "revoke"; kind: Kind; target: string; seen?: string; again?: true }
  | { type: "respond"; reviewed: RequestView; response: RequestResponse };

export function visible(snapshot: Snapshot, now: number) {
  const { account, requests } = snapshot;
  if (account.expiresAt <= now) return [];
  return requests.filter(
    (r) =>
      r.installation === account.installation &&
      r.state === "pending" &&
      r.expiresAt > now &&
      r.rows.some((row) => !row.answered && row.actions.length > 0),
  );
}

// One instance per connection. Keep dismissed IDs through temporary network loss.
export class Alerts {
  private readonly seen = new Map<string, number>();
  private readonly callers = new Map<string, number>();
  private next = 0;
  update(snapshot: Snapshot, now: number) {
    for (const map of [this.seen, this.callers])
      for (const [key, end] of map) if (end <= now) map.delete(key);
    let send = false;
    for (const r of visible(snapshot, now)) {
      if (this.seen.has(r.id)) continue;
      this.seen.set(r.id, r.expiresAt);
      if (this.next > now || this.callers.has(r.caller)) continue;
      this.callers.set(r.caller, now + 60000);
      this.next = now + 15000;
      send = true;
    }
    return send;
  }
}
