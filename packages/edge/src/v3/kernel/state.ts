// The read snapshot of the map UI (`GET /api/state`) and its layout write (`PUT /api/layout`).
import type { Card, Graph, Member, MemberId, Room, Wire } from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { answerableAsks } from "./asks.ts";
import { PAUSE_KEY } from "./op.ts";

/**
 * Everything the map draws. It never holds a store value: those stay in `values` and leave only through the
 * `stores` ops. Known limit: every person sees the whole graph. Revisit with a per-viewer filter before cutover.
 */
export interface V3State {
  readonly rooms: readonly Room[];
  readonly cards: readonly Card[];
  readonly members: readonly Member[];
  readonly memberEdges: readonly { readonly setId: MemberId; readonly memberId: MemberId }[];
  readonly wires: readonly Wire[];
  /** Each `ui_layout` scope with its body. */
  readonly uiLayout: Readonly<Record<string, store.Json>>;
  readonly paused: boolean;
  /** The pending Asks that this viewer can answer. */
  readonly pendingAsksCount: number;
}

/** The map is for people. Tokens, repos and places call ops through `/op` and `/mcp`. */
export const canReadState = (graph: Graph, memberId: MemberId) => {
  const member = graph.members.get(memberId);
  return member?.kind === "leaf" && member.verifier === "person";
};

export function readState(sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): V3State {
  const members = [...graph.members.values()];
  const uiLayout: Record<string, store.Json> = {};
  for (const { scope } of sql.exec<{ scope: string }>("SELECT scope FROM ui_layout ORDER BY scope")) {
    const body = store.getLayout(sql, scope);
    if (body !== null) uiLayout[scope] = body;
  }
  return {
    rooms: [...graph.rooms.values()],
    cards: [...graph.cards.values()],
    members,
    memberEdges: members.flatMap((member) =>
      member.kind === "set" ? member.memberIds.map((memberId) => ({ setId: member.id, memberId })) : [],
    ),
    wires: [...graph.wires.values()],
    uiLayout,
    paused: store.getMeta(sql, PAUSE_KEY) === "1",
    pendingAsksCount: answerableAsks(sql, graph, viewer, now).length,
  };
}

/** A layout body is grid data only. The cap keeps one tab from filling the Durable Object. */
export const LAYOUT_MAX_CHARS = 256 * 1024;

export const LayoutWrite = Schema.Struct({
  scope: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  body: Schema.Unknown,
});
