// "Revoke" in Manage access: what the person reads before it, what it does and what they read after it.
import { utcTime, type MemberId } from "@kitshn/core";
import { addChange } from "../db/store.ts";
import { encodePatch } from "../kernel/changes.ts";
import { signsInToSites } from "../kernel/content.ts";
import { openPorts, outsideOf, type SignedOut } from "../kernel/openers.ts";
import { endAccess, NOTHING_ENDED, type EndedAccess } from "../kernel/passes.ts";
import { appsOpenedBy } from "../oauth/connections.ts";
import { allow, digest, wellFormed, type Session, type Sessions } from "./session.ts";
import type { Transport } from "./transport.ts";

/** Which apps lose their access, and what stays open, when somebody signs these logins of this person out. They read it before they do. */
export function leftOpen(s: Sessions, member: string) {
  let sites: boolean | undefined;
  return (who: SignedOut) => {
    const ports = openPorts(s.sql, outsideOf(s.sql, who, s.now()));
    sites ??= signsInToSites(s.sql, member as MemberId, s.now());
    const apps = appsOpenedBy(s.sql, who).map((row) => row.client_name);
    return {
      ...(apps.length > 0 ? { apps } : {}),
      ...(ports.length > 0 ? { ports } : {}),
      ...(sites ? { sites } : {}),
    };
  };
}

/** What closed and what stays open, for the person who signed a login out. `requests`: how many of its requests closed. */
export function afterwards(
  sql: SqlStorage,
  { closes, looks, codes, outside, apps }: EndedAccess,
  requests: number,
  other: "" | "other ",
  here: boolean,
): readonly string[] {
  const closed = closes.length + looks.length + outside.filter((each) => "tail" in each).length > 0;
  return [
    ...(closed ? ["kitshn closed what it had open, such as a terminal or a port."] : []),
    ...(apps.length > 0
      ? [
          `${new Intl.ListFormat("en", { type: "conjunction" }).format(apps)} ${apps.length === 1 ? "is" : "are"} disconnected.`,
        ]
      : []),
    ...(codes.length > 0 ? ["The code that it got for a machine does not work any more."] : []),
    ...openPorts(sql, outside).map((port) =>
      port.until === null
        ? `${port.name} stays open at its address until somebody stops it.`
        : `${port.name} stays open for ${port.ip} until ${utcTime(port.until)}, because its machine cannot close that before.`,
    ),
    ...(requests === 0
      ? []
      : [
          `${requests === 1 ? `Its ${other}open request is` : `Its ${requests} ${other}open requests are`} closed too.`,
        ]),
    ...(here ? ["You are signed out here too."] : []),
  ];
}

export function otherSessions(s: Sessions, actor: Session) {
  const login = s.live(actor.id);
  return s.sql
    .exec<{ id: string; login: string; name: string; expires: number }>(
      `SELECT id,handle_hash AS login,name,expires FROM auth_sessions WHERE member=? AND authority=? AND active=1 AND id<>? AND expires>? AND digest NOT IN (SELECT digest FROM auth_signouts) AND (device IS NULL OR device IN (SELECT id FROM verification_keys WHERE revoked=0)) ORDER BY expires,id`,
      actor.member,
      login.authority,
      actor.id,
      s.now(),
    )
    .toArray()
    .map((row) => ({ ...row, reference: digest("revoke:" + row.id) }));
}

/** The end of `seen`, if the question said that this login ends too. */
const SHARED = ".shared";

/** The one calculation behind the question and the action. It writes nothing. */
function chosen({ sessions: s, bindings }: Transport, actor: Session, body: Record<string, unknown>) {
  const { kind, target } = body;
  wellFormed(typeof target === "string" && (kind === "sessions" || kind === "devices"));
  let logins: readonly string[];
  if (kind === "devices") {
    allow(bindings.authorizeKey?.(actor, "revoke", target) === true, { reason: "device-removed" });
    s.key(s.live(actor.id), target);
    logins = s.loginsOf(target, actor.member);
  } else {
    const found = otherSessions(s, actor).find((x) => x.reference === target);
    allow(found, { reason: "session-gone" });
    logins = [found.login];
  }
  const own = s.starter(actor.id).login;
  const who = s.ending(logins, actor.member, own);
  const shared = s.shares(actor.id, who.signIns);
  const question = {
    /** The names of all other logins that end, the chosen one first. None: nobody else is signed out. */
    logins: s.namesOf([...new Set([...logins, ...who.logins])].filter((login) => login !== own)),
    /** This login ends too, because it is on the same Cloudflare sign-in. */
    shared,
    ...(who.logins.length > 0 ? leftOpen(s, actor.member)(who) : {}),
  };
  return {
    kind,
    target,
    who,
    here: shared || who.logins.includes(own),
    question: { ...question, seen: digest(JSON.stringify([who.logins, question])) + (shared ? SHARED : "") },
  };
}
export const signOutQuestion = (...args: Parameters<typeof chosen>) => chosen(...args).question;

/**
 * Signs them out. With `seen`, which a question had, it does nothing if another question is the right one by now, and
 * answers with that one. After `again` it goes on for everything but one: nobody is signed out here without a warning. An
 * older Kitshn Desktop sends no `seen`.
 */
export function signOut(
  runtime: Transport,
  actor: Session,
  body: Record<string, unknown>,
  changed: (ended: EndedAccess) => void,
) {
  const { sessions: s, requests } = runtime;
  let ended: EndedAccess | undefined;
  const reply = s.store.transactionSync(() => {
    const { kind, target, who, here, question } = chosen(runtime, actor, body);
    const { seen, again } = body;
    if (seen !== undefined && seen !== question.seen) {
      wellFormed(typeof seen === "string" && (again === undefined || again === true));
      if (!again || (question.shared && !seen.endsWith(SHARED))) return { accepted: false, question };
    }
    const closed = who.logins.length === 0 ? 0 : (requests?.actions(actor).endRequests(who.logins) ?? 0);
    if (kind === "devices") s.revokeKey(actor.id, target);
    if (who.logins.length > 0) s.end(who);
    const access = who.logins.length === 0 ? NOTHING_ENDED : endAccess(s.store, who, s.now());
    ended = access;
    // Every owner reads History, and only this person may read the name of their login.
    addChange(s.sql, {
      at: s.now(),
      member: actor.member as MemberId,
      summary: kind === "devices" ? "login.untrust_device" : "login.sign_out",
      patch: encodePatch([]),
      undoes: null,
      undoBlocked:
        kind === "devices"
          ? "The device is not trusted any more. Trust it again under Manage access."
          : "The login is signed out. Sign in there again instead.",
    });
    const names = new Intl.ListFormat("en", { type: "conjunction" }).format(question.logins);
    const message = [
      ...(kind === "devices" ? ["This device is not trusted any more."] : []),
      ...(question.logins.length > 0
        ? [`${names} ${question.logins.length === 1 ? "is" : "are"} signed out.`]
        : []),
      ...afterwards(s.sql, access, closed, "", here),
    ].join(" ");
    return { accepted: true, message };
  });
  // It closes the open maps of this person, so not for an answer that only asks again.
  if (ended) changed(ended);
  return reply;
}
