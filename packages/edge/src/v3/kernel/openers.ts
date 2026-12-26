// Who opened something that goes on after its call, so that it ends when somebody signs that login out (`endAccess`).
import type { CardId } from "@kitshn/core";
import { cardTitle, loadGraph } from "./graph.ts";
import { daemonTunnels } from "./hosts.ts";
import { deletePluginKv, putPluginKv } from "../db/store.ts";
import { type Caller, OpFailure } from "./op.ts";

export interface Opener {
  readonly login?: string;
  /** The digest of the Access assertion of the call. A client that sends no login has it too. */
  readonly signIn?: string;
}
/** For everything that opens something. It refuses a caller of whom nobody could say later that it was theirs. */
export function openerOf({ login, signIn, unnamed }: Pick<Caller, "login" | "signIn" | "unnamed">): Opener {
  if (unnamed !== undefined) throw new OpFailure("refused", unnamed);
  return {
    ...(login === undefined ? {} : { login: login.login }),
    ...(signIn === undefined ? {} : { signIn }),
  };
}

/** The logins of one person that somebody signs out. */
export interface SignedOut {
  readonly member: string;
  readonly logins: readonly string[];
  /** The sign-ins at Cloudflare of the logins of this person that go on. */
  readonly stays: readonly string[];
}
/**
 * Whether it ends with these logins. What names no login ends too, unless it belongs to a sign-in that goes on: its
 * own sign-in can have run out since, and then nobody can say whose it was.
 */
export const opened = (
  { login, signIn }: Opener,
  caller: string,
  { member, logins, stays }: SignedOut,
): boolean =>
  caller === member &&
  (login === undefined ? signIn === undefined || !stays.includes(signIn) : logins.includes(login));

/** What is open outside of kitshn. Every other thing is a Session or an hour on approvals. */
export type Outside =
  /** A port for one IP address on an own share. Its machine closes it at its time, and no message closes it before. */
  | { readonly door: { readonly cardId: CardId; readonly ip: string } }
  /** A local port on an own share (`kitshn share`). It is open until somebody stops it. */
  | { readonly share: CardId }
  /** The live logs of a Worker, which come straight from Cloudflare. */
  | { readonly tail: { readonly script: string; readonly id: string } };
type Entry = Outside & Opener & { readonly caller: string; readonly until: number };

/** A share has no end of its own. */
export const NO_END = Number.MAX_SAFE_INTEGER;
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
export function noteOutside(
  sql: SqlStorage,
  by: Pick<Caller, "memberId" | "login" | "signIn" | "unnamed">,
  what: Outside,
  until: number,
  now: number,
): void {
  const opener = openerOf(by);
  for (const old of entries(sql)) if (old.until <= now) deletePluginKv(sql, OUTSIDE, old.key);
  const key = keyOf(by.memberId, what);
  // Whoever opens it again has it from now on.
  deletePluginKv(sql, OUTSIDE, key);
  if (opener.login === undefined && opener.signIn === undefined) return;
  const entry: Entry = { ...what, ...opener, caller: by.memberId, until };
  const { buffer } = new TextEncoder().encode(JSON.stringify(entry));
  putPluginKv(sql, OUTSIDE, key, buffer);
}
/** Two people behind one address have a door each. */
const keyOf = (caller: string, what: Outside) =>
  "door" in what
    ? "door:" + JSON.stringify([caller, what.door.cardId, what.door.ip])
    : "share" in what
      ? "share:" + what.share
      : "tail:" + what.tail.id;
/** Somebody stopped it. */
export const forgetShare = (sql: SqlStorage, share: CardId) =>
  deletePluginKv(sql, OUTSIDE, keyOf("", { share }));
/** What they still have open there. */
export const outsideOf = (sql: SqlStorage, who: SignedOut, now: number) =>
  entries(sql).filter((each) => each.until > now && opened(each, each.caller, who));
/** A port that stays open. `until: null`: until somebody stops it. */
type OpenPort = { readonly name: string; readonly card: string } & (
  { readonly ip: string; readonly until: number } | { readonly until: null }
);
/** The ports among them, for a person who sees their cards. */
export function openPorts(sql: SqlStorage, outside: ReturnType<typeof outsideOf>): readonly OpenPort[] {
  if (outside.length === 0) return [];
  const graph = loadGraph(sql);
  return outside.flatMap((each): readonly OpenPort[] => {
    const id = "door" in each ? each.door.cardId : "share" in each ? each.share : null;
    const card = id === null ? undefined : graph.cards.get(id);
    if (!card) return [];
    const named = { name: cardTitle(card), card: card.id };
    if ("door" in each) return [{ ...named, ip: each.door.ip, until: each.until }];
    const open = daemonTunnels(sql, graph).some(
      ({ cardId, approved }) => cardId === card.id && approved === undefined,
    );
    return open ? [{ ...named, until: null }] : [];
  });
}
