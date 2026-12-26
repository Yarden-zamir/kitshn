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
/** `shared`: it uses the same Cloudflare sign-in as this login, so both end together. */
type Entry = { id: string; label: string; expiresAt: number | null; shared?: boolean } & Pick<
  NonNullable<RequestView["login"]>,
  "ports" | "sites"
>;
export interface Snapshot {
  account: Account;
  requests: RequestView[];
  sessions: Entry[];
  devices: Entry[];
  bound: string | null;
  /** What the last action did, in the words of kitshn. */
  notice?: string;
}
export type Action =
  | { type: "refresh" | "reconnect" | "signOut" | "prepare" | "cancelKey" }
  | { type: "bind" | "enroll"; fingerprint: string }
  | { type: "disown"; request: string }
  | { type: "revoke"; kind: "sessions" | "devices"; target: string }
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
