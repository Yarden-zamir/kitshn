// `access/signed-in`: the visitors of a Site for anyone who signs in, and the block of one of them. Both need `control`,
// because a list of who writes here is for the owner only. An ID names nobody, and kitshn knows no more.
import { BY_CALL, READS, TARGET, VISITOR_ID, decides, type CardId, type MemberId } from "@kitshn/core";
import { Schema } from "effect";
import type { BlockedVisitor } from "../kernel/visitors.ts";
import type { EdgeSiteBackend } from "../site/submissions.ts";
import { CardIdSchema, callOp, onCard, type PluginOp } from "./contract.ts";

/** The list holds at most this many visitors, and this many blocked ones. */
export const MAX_VISITORS_LIST = 50;

export interface SiteBlocks {
  /** The newest first. */
  list(cardId: CardId): readonly BlockedVisitor[];
  /**
   * Writes the block or its end down, as a change in History, then ends the open live connections of the visitor.
   * `closed`: the Site confirmed that. A call that changes nothing still ends them, so a second try repairs the first.
   */
  set(
    cardId: CardId,
    visitorId: string,
    blocked: boolean,
    memberId: MemberId,
  ): Promise<{ readonly changeId: string; readonly closed: boolean }>;
}

const VisitorId = Schema.String.check(Schema.isPattern(VISITOR_ID));
const Visitor = {
  id: Schema.String,
  /** Its entries in the collections. */
  rows: Schema.Int,
  /** Its uploads. */
  files: Schema.Int,
  /** Its writes of this day (UTC) that count for the limit. */
  today: Schema.Int,
};

export function siteVisitorOps(config: {
  readonly blocks: SiteBlocks;
  /** null: a plain static Site, which stores nothing. */
  readonly backend: (cardId: CardId) => EdgeSiteBackend | null;
  /** Throws for a Site on a machine: it knows no such visitor. */
  readonly onEdge: (cardId: CardId) => void;
}) {
  const visitor = { cardId: TARGET, visitorId: decides("Visitor") } as const;
  return {
    visitors: callOp({
      description:
        "List the visitors of a Site that are no Members and left something in it, the busiest first: an ID, never an email, with the number of rows, files and writes of today. Also the blocked ones, the newest first. At most 50 of each. `today` counts the writes of all people who are no Members, also without a login.",
      input: Schema.Struct({ cardId: CardIdSchema }),
      output: Schema.Struct({
        visitors: Schema.Array(Schema.Struct(Visitor)),
        blocked: Schema.Array(Schema.Struct({ ...Visitor, at: Schema.Number })),
        /** There are more than this answer holds. */
        more: Schema.Boolean,
        /**
         * The writes of this day (UTC) that count for `visitorLimits.perDay`, also of people without a login. null: the
         * Site runs on a machine, which counts them itself.
         */
        today: Schema.NullOr(Schema.Int),
      }),
      ...onCard("control"),
      read: "rule",
      shows: { cardId: TARGET },
      after: READS,
      async run(_context, { cardId }) {
        const all = config.blocks.list(cardId);
        const backend = config.backend(cardId);
        const { visitors, blocked, more, today } = (await backend?.visitors(
          all.map(({ id }) => id),
          MAX_VISITORS_LIST,
        )) ?? {
          visitors: [],
          blocked: all.map(({ id }) => ({ id, rows: 0, files: 0, today: 0 })),
          more: false,
          today: null,
        };
        return {
          visitors: [...visitors],
          blocked: blocked.slice(0, MAX_VISITORS_LIST).map((each, i) => ({ ...each, at: all[i]!.at })),
          more: more || all.length > MAX_VISITORS_LIST,
          today,
        };
      },
    }),
    block_visitor: callOp({
      description:
        "Close a Site for one visitor that is no Member, from their next request on and in open live connections. Take the ID from site.visitors or from createdBy of a row. Their rows stay. They can come back with another email address.",
      input: Schema.Struct({ cardId: CardIdSchema, visitorId: VisitorId }),
      output: Schema.Struct({
        changeId: Schema.String,
        /** false: the block holds, but an open live connection may still get updates. Send the call again. */
        connectionsClosed: Schema.Boolean,
      }),
      ...onCard("control"),
      lowersAccess: true,
      ask: { text: "block a visitor of {card}" },
      shows: visitor,
      after: BY_CALL,
      beforeAsk: ({ cardId }) => config.onEdge(cardId),
      async run({ caller }, { cardId, visitorId }) {
        config.onEdge(cardId);
        const { changeId, closed } = await config.blocks.set(cardId, visitorId, true, caller.memberId);
        return { changeId, connectionsClosed: closed };
      },
    }),
    unblock_visitor: callOp({
      description:
        "Take back site.block_visitor: the visitor holds again what the Wire to Anyone who signs in gives.",
      input: Schema.Struct({ cardId: CardIdSchema, visitorId: VisitorId }),
      output: Schema.Struct({ changeId: Schema.String }),
      ...onCard("control"),
      ask: { text: "let a blocked visitor back into {card}" },
      shows: visitor,
      after: { undo: "call", access: "forever" },
      async run({ caller }, { cardId, visitorId }) {
        const { changeId } = await config.blocks.set(cardId, visitorId, false, caller.memberId);
        return { changeId };
      },
    }),
  } satisfies Record<string, PluginOp>;
}
