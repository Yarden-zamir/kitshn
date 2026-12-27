// What the people who decide about a request of a connected app read about it.
import { wholeMap } from "@kitshn/core";
import type { AskingApp, Graph, MemberId } from "@kitshn/core";
import { nameOf } from "../kernel/graph.ts";
import { seenMap } from "../kernel/state.ts";
import { holdsTopRoom } from "../kernel/top-room.ts";
import { connectionOfMember } from "./connections.ts";
import { isThisComputer } from "./registration.ts";

/** Where the answers of an app go. null: to a program on the computer of the person who connected it. */
export const hostOf = (redirectHost: string) =>
  isThisComputer(new URL("http://" + redirectHost)) ? null : redirectHost;

/** Whether this person may disconnect it: it is theirs, or they manage all Members. */
export const mayDisconnect = (graph: Graph, reader: MemberId, grantedBy: MemberId, now: number) =>
  reader === grantedBy || holdsTopRoom(graph, reader, "member.delete", now);

/** null: this Member is no connected app. A reader who does not see the person who connected it reads no name. */
export function askingApp(
  sql: SqlStorage,
  graph: Graph,
  memberId: MemberId,
  reader: MemberId,
  now: number,
): AskingApp | null {
  const member = graph.members.get(memberId);
  if (member?.kind !== "leaf" || member.verifier !== "oauth") return null;
  const row = connectionOfMember(sql, memberId);
  if (row === null) return null;
  const you = row.granted_by === reader;
  const seen = you ? undefined : seenMap(graph, reader, "state.read", now).members;
  const by = seen?.find(({ id }) => id === row.granted_by);
  return {
    host: hostOf(row.redirect_host),
    // Their own name.
    by: you ? nameOf(wholeMap(graph), reader) : (by?.name ?? null),
    you,
    ends: mayDisconnect(graph, reader, row.granted_by, now),
  };
}
