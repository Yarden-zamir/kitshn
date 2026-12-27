// Keep only the static recipe. Never serialize arbitrary capability inputs, responses or file bodies.
import {
  callerLeaves,
  canonicalJson,
  EVERYONE_MEMBER_ID,
  PLACE_EDGE_ID,
  type Card,
  cardTarget,
  effectiveAudience,
  roomTarget,
  type CardId,
  type Graph,
  type MemberId,
  type OpInput,
  type RoomId,
} from "@kitshn/core";
import { createHmac } from "node:crypto";
import { isRelativePath } from "@kitshn/core/paths";
import { RESERVED_UPLOAD_PREFIX, UPLOADS_DIR } from "@kitshn/core/active-site";
import { OpFailure, type Caller } from "./op.ts";
import { fingerprint } from "./asks.ts";
import { replacedBy } from "./ask-state.ts";
import { operationReference } from "./operation-references.ts";
import * as store from "../db/store.ts";
import { pruneAt, reserveSite } from "./release-store.ts";

type Create = OpInput<"card.create">;
export type Draft = Create & { siteDrop: NonNullable<Create["siteDrop"]> };
export type DropRow = {
  caller: MemberId;
  request_id: string;
  card_id: CardId | null;
  room: RoomId;
  principal: string;
  audience: string;
  binding: string;
  draft: string | null;
  ask_id: string | null;
  created: number;
};

// A Member can be reassigned to a different login. Never transfer an unfinished release with it.
export function releasePrincipal(graph: Graph, member: MemberId, binding: string) {
  const leaf = graph.members.get(member);
  if (leaf?.kind !== "leaf") throw new OpFailure("refused", "Sign in to inspect your own deployment.");
  return fingerprint(binding, [leaf.verifier, leaf.externalId]);
}

/** Who can open the Room of a drop, or the Card that it made there. */
export function dropAudience(
  key: Uint8Array,
  graph: Graph,
  member: MemberId,
  room: RoomId,
  now: number,
  card: CardId | null = null,
) {
  const leaf = graph.members.get(member);
  if (leaf?.kind !== "leaf" || !callerLeaves(graph, member).size || member === EVERYONE_MEMBER_ID)
    throw new OpFailure("refused", "Sign in to publish a page.");
  if (!graph.rooms.has(room)) throw new OpFailure("refused", "Choose an available Room for the page.");
  const audience = {
    identity: leaf.externalId,
    grants: effectiveAudience(graph, card ? cardTarget(card) : roomTarget(room), now).grants,
  };
  // Keep the original site.drop binding synchronous across authorization and commit.
  return createHmac("sha256", key)
    .update("site.drop\n" + canonicalJson(audience))
    .digest("hex");
}

/** The same page for the same caller, whatever the request ID: `publish` sends a new one with each request. */
export const sameDrop = (key: Uint8Array, { name, roomId, siteDrop }: Draft) =>
  createHmac("sha256", key)
    .update("site.same\n" + canonicalJson({ name, roomId, siteDrop: { ...siteDrop, requestId: null } }))
    .digest("hex");

export function findDrop(sql: SqlStorage, member: MemberId, id: string) {
  return sql
    .exec<DropRow>("SELECT * FROM site_drops WHERE caller=? AND request_id=?", member, id)
    .toArray()[0];
}

/** The request that made this page, where combined approvals asked for it. null: an ordinary one, or none. */
export const requestOfDrop = (sql: SqlStorage, { ask_id: id }: Pick<DropRow, "ask_id">) =>
  id !== null && store.identityEnabled(sql) && operationReference(sql, id) ? id : null;

/** So long the first files of a page can take, once somebody approved it. */
export const FILES_WAIT_MS = 24 * 60 * 60_000;

export function bindDrop(
  sql: SqlStorage,
  graph: Graph,
  caller: Caller,
  input: Create,
  binding: string,
  audience: string,
  now: number,
) {
  const { siteDrop, name, roomId } = input;
  const workload = { driver: "site", hostname: null, name };
  if (
    !siteDrop ||
    caller.plugin ||
    caller.siteButton ||
    caller.cause ||
    caller.preview ||
    caller.oidcRepoId ||
    canonicalJson(input) !==
      canonicalJson({ name, roomId, siteDrop, placeId: null, capabilities: { workload } })
  )
    throw new OpFailure("invalid", "Create an empty edge Site for this drop.");
  const problem = fileProblem(siteDrop.files);
  if (problem) throw new OpFailure("invalid", problem);
  const previous = findDrop(sql, caller.memberId, siteDrop.requestId);
  if (
    previous &&
    (previous.binding !== binding || previous.card_id || !previous.draft || previous.audience !== audience)
  )
    throw new OpFailure("refused", "This drop changed or was already accepted. Check Activity.");
  return (card: CardId | null, ask: string | null) => {
    if (
      previous &&
      previous.ask_id !== ask &&
      // The gate found it for exactly this call and this caller.
      !(ask !== null && requestOfDrop(sql, { ask_id: ask })) &&
      !(previous.ask_id !== null && ask !== null && replacedBy(sql, previous.ask_id, ask))
    )
      throw new OpFailure("refused", "Check the original approval in Activity.");
    sql.exec(
      `INSERT INTO site_drops(caller,request_id,room,audience,binding,draft,created,card_id,ask_id,principal)
 VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(caller,request_id) DO UPDATE SET card_id=excluded.card_id,ask_id=excluded.ask_id`,
      caller.memberId,
      siteDrop.requestId,
      roomId,
      audience,
      binding,
      JSON.stringify(input),
      now,
      card,
      card && !requestOfDrop(sql, { ask_id: ask }) ? null : ask,
      releasePrincipal(graph, caller.memberId, binding),
    );
    if (card) reserveSite(sql, card);
    if (card && ask) {
      sql.exec("UPDATE asks SET spec=json_set(spec,'$.publish.cardId',?) WHERE id=?", card, ask);
      // Without a file by then, the Card goes (site-prune.ts).
      pruneAt(sql, card, store.getAsk(sql, ask)?.expiresAt ?? now + FILES_WAIT_MS);
    }
  };
}

export function fileProblem(files: Draft["siteDrop"]["files"]) {
  if (new TextEncoder().encode(JSON.stringify(files)).length > 1024 * 1024)
    return "The Site file manifest exceeds 1 MiB.";
  let previous = "";
  for (const { path } of files) {
    if (
      path <= previous ||
      !isRelativePath(path) ||
      path.split("/").some((segment) => segment.startsWith(".")) ||
      path.startsWith(RESERVED_UPLOAD_PREFIX) ||
      path.startsWith(UPLOADS_DIR)
    )
      return "Use unique, sorted, visible Site paths outside reserved directories.";
    previous = path;
  }
  return null;
}

export function dropMatches(graph: Graph, drop: DropRow, draft: Draft, key: Uint8Array, card?: Card | null) {
  if (!graph.rooms.has(drop.room)) return false;
  if (
    drop.card_id &&
    (!card ||
      card.id !== drop.card_id ||
      card.placeId !== PLACE_EDGE_ID ||
      card.roomId !== drop.room ||
      canonicalJson(card.capabilities.workload?.config ?? null) !==
        canonicalJson(draft.capabilities.workload) ||
      card.capabilities.data)
  )
    return false;
  return dropAudience(key, graph, drop.caller, drop.room, Date.now(), drop.card_id) === drop.audience;
}
