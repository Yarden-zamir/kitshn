import type { MemberId } from "@kitshn/core";
import { signsInToSites } from "../kernel/content.ts";
import { openPorts, outsideOf } from "../kernel/openers.ts";
import type { Session, Sessions } from "./session.ts";

/** What stays open when this person signs other logins of theirs out. They read it before they do. */
export function leftOpen(s: Sessions, actor: Session) {
  let sites: boolean | undefined;
  return (logins: readonly string[]) => {
    const who = s.ending(logins, actor.member, s.starter(actor.id).login);
    const ports = openPorts(s.sql, outsideOf(s.sql, who, s.now()));
    sites ??= signsInToSites(s.sql, actor.member as MemberId, s.now());
    return { ...(ports.length > 0 ? { ports } : {}), ...(sites ? { sites } : {}) };
  };
}
