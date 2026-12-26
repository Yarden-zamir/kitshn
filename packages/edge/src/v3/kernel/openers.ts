// Who opened something that goes on after its call, so that it ends when somebody signs that login out (`endAccess`).
import type { CardId } from "@kitshn/core";
import { cardTitle } from "./graph.ts";
import { deletePluginKv, getCard, putPluginKv } from "../db/store.ts";
import type { Caller } from "./op.ts";

export interface Opener {
  readonly login?: string;
  /** The digest of the Access assertion of the call. A client that sends no login has it too. */
  readonly signIn?: string;
}
export const openerOf = ({ login, signIn }: Pick<Caller, "login" | "signIn">): Opener => ({
  ...(login === undefined ? {} : { login: login.login }),
  ...(signIn === undefined ? {} : { signIn }),
});

/** The logins that somebody signs out, with their sign-ins at Cloudflare. */
export interface SignedOut {
  readonly logins: readonly string[];
  readonly signIns: readonly string[];
}
/** A login counts for itself, because another one on the same sign-in can go on. */
export const opened = ({ login, signIn }: Opener, { logins, signIns }: SignedOut): boolean =>
  login === undefined ? signIn !== undefined && signIns.includes(signIn) : logins.includes(login);

/** What is open outside of kitshn. Every other thing is a Session or an hour on approvals. */
export type Outside =
  /** A port for one IP address on an own share. Its machine closes it at its time, and no message closes it before. */
  | { readonly door: { readonly cardId: CardId; readonly ip: string } }
  /** The live logs of a Worker, which come straight from Cloudflare. */
  | { readonly tail: { readonly script: string; readonly id: string } };
type Entry = Outside & Opener & { readonly until: number };

/** Cloudflare ends live logs after some hours. Until then kitshn remembers who started them. */
export const TAIL_MS = 24 * 60 * 60_000;
const OUTSIDE = "opened";
const entries = (sql: SqlStorage) =>
  sql
    .exec<{ key: string; blob: ArrayBuffer }>(
      "SELECT scope_key AS key, blob FROM plugin_kv WHERE plugin_kind=?",
      OUTSIDE,
    )
    .toArray()
    .map(({ key, blob }) => ({ key, ...(JSON.parse(new TextDecoder().decode(blob)) as Entry) }));

/** Remembers it until its time. A call that names nobody, such as one of a machine, has no login that can end. */
export function noteOutside(sql: SqlStorage, by: Opener, what: Outside, until: number, now: number): void {
  if (by.login === undefined && by.signIn === undefined) return;
  for (const old of entries(sql)) if (old.until <= now) deletePluginKv(sql, OUTSIDE, old.key);
  const entry: Entry = { ...what, ...by, until };
  const { buffer } = new TextEncoder().encode(JSON.stringify(entry));
  putPluginKv(sql, OUTSIDE, "door" in what ? JSON.stringify(what.door) : what.tail.id, buffer);
}
/** What they still have open there. */
export const outsideOf = (sql: SqlStorage, who: SignedOut, now: number) =>
  entries(sql).filter((each) => each.until > now && opened(each, who));
/** The doors among them, in the words of a person who sees their cards. */
export function openPorts(sql: SqlStorage, outside: ReturnType<typeof outsideOf>) {
  return outside.flatMap((each) => {
    const card = "door" in each ? getCard(sql, each.door.cardId) : null;
    return "door" in each && card ? [{ name: cardTitle(card), ip: each.door.ip, until: each.until }] : [];
  });
}
