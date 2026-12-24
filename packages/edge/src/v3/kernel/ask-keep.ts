// `approval/same-approver`: a release, a page and a move say who can open the app, so another audience ends their
// approval. Somebody who approved such a call and then approves a change of the audience knows both, so their approval
// goes on. This runs in the transaction that writes the change.
import {
  cardTarget,
  roomTarget,
  type AskId,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
} from "@kitshn/core";
import { APPROVED_UNTIL, VERSION_APPROVALS, WAITING_APPROVALS, sqlList } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { BINDS } from "./ask-binds.ts";
import { approvalEnds, decodeSpec, reviewKey, type AskSpec } from "./asks.ts";
import { isGone } from "./ask-state.ts";
import { loadGraph } from "./graph.ts";
import { isPerson } from "./person-gate.ts";
import { approvalLapsed } from "./op.ts";
import { opensToNobodyNew, viewersOf } from "./page.ts";
import { dropAudience, findDrop } from "./site-drop.ts";

const SAYS_WHO_OPENS = sqlList(Object.keys(BINDS).filter((op) => BINDS[op]!.audience === "approver"));

/** Two logins of one person. A token in the same account acts for them and does not know what they saw. */
const samePerson = (graph: Graph, a: MemberId, b: MemberId) =>
  isPerson(graph, a) &&
  isPerson(graph, b) &&
  (a === b || (graph.identityOf.has(a) && graph.identityOf.get(a) === graph.identityOf.get(b)));

/** `askId`: the approval of the change that this transaction wrote. `before`: the map without that change. */
export function keepApprovals(
  sql: SqlStorage,
  before: Graph,
  askId: AskId,
  askKey: Uint8Array,
  now: number,
): void {
  const by = decodeSpec(store.getAsk(sql, askId)!.spec).answer!.by as MemberId;
  const others = sql
    .exec<store.AskRow>(
      // Each half has an index of its own, so the approvals that ran cost nothing. An approval of new versions of a page
      // goes on for a day after the answer. A release that has not gone live yet still needs the approval that it used.
      `SELECT * FROM asks INDEXED BY asks_waiting WHERE ${WAITING_APPROVALS} AND expires_at>?1 AND id<>?2 AND shape IN (${SAYS_WHO_OPENS})
       UNION ALL SELECT * FROM asks INDEXED BY asks_versions WHERE ${VERSION_APPROVALS} AND ${APPROVED_UNTIL}>?1 AND id<>?2
         AND NOT (${WAITING_APPROVALS} AND expires_at>?1)
       UNION SELECT * FROM asks WHERE id<>?2 AND id IN (SELECT json_extract(plan,'$.approvalId') FROM site_releases
         INDEXED BY site_visible WHERE state IN ('staging','activating') UNION ALL SELECT approval FROM deploy_starts)`,
      now,
      askId,
    )
    .toArray()
    .map(store.ask)
    .map((ask) => ({ ask, spec: decodeSpec(ask.spec) }))
    .filter(({ spec }) => spec.answer && samePerson(before, spec.answer.by as MemberId, by));
  if (others.length === 0) return;
  const after = loadGraph(sql);
  for (const { ask, spec } of others)
    try {
      keep(sql, ask, spec, { before, after, askKey, now });
    } catch (error) {
      // The app or its Room is gone, and the approval with it.
      if (!isGone(error)) throw error;
    }
}

function keep(
  sql: SqlStorage,
  ask: store.Ask,
  spec: AskSpec,
  {
    before,
    after,
    askKey,
    now,
  }: { readonly before: Graph; readonly after: Graph; readonly askKey: Uint8Array; readonly now: number },
): void {
  const answer = spec.answer!;
  const key = (graph: Graph, audience: boolean) => reviewKey(graph, ask, spec, now, answer, audience);
  // Only the audience may differ. Another name, Room or version needs a new look.
  if (
    !approvalLapsed(before, ask, spec, now, spec.usedAt !== null) &&
    key(before, false) === key(after, false)
  ) {
    const review = key(after, true);
    if (review !== answer.review)
      sql.exec("UPDATE asks SET spec=json_set(spec,'$.answer.review',?) WHERE id=?", review, ask.id);
  }
  const { publish } = spec;
  if (!publish || approvalEnds(ask, publish.requestId) <= now) return;
  const page = publish.cardId
    ? cardTarget(publish.cardId as CardId)
    : roomTarget(spec.requirements[0]!.targetId as RoomId);
  const viewers = viewersOf(after, page, now);
  if (!opensToNobodyNew(spec, viewersOf(before, page, now))) return;
  if (!opensToNobodyNew(spec, viewers))
    sql.exec(
      "UPDATE asks SET spec=json_set(spec,'$.publish.viewers',json(?)) WHERE id=?",
      JSON.stringify([...viewers.keys()].sort()),
      ask.id,
    );
  // Until its first files arrive, the page also holds who could open it when it was made.
  const drop = findDrop(sql, ask.caller as MemberId, publish.requestId);
  if (!drop?.draft) return;
  const audience = (graph: Graph) => dropAudience(askKey, graph, drop.caller, drop.room, now, drop.card_id);
  if (audience(before) === drop.audience)
    sql.exec(
      "UPDATE site_drops SET audience=? WHERE caller=? AND request_id=?",
      audience(after),
      drop.caller,
      drop.request_id,
    );
}
