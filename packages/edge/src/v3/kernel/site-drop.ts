// Keep only the static recipe. Never serialize arbitrary capability inputs, responses or file bodies.
import {
  canonicalJson,
  askBinding,
  effectiveAudience,
  roomTarget,
  type CardId,
  type Graph,
  type MemberId,
  type OpInput,
  type RoomId,
} from "@kitshn/core";
import { isRelativePath } from "@kitshn/core/paths";
import { RESERVED_UPLOAD_PREFIX, UPLOADS_DIR } from "@kitshn/core/active-site";
import { OpFailure, type Caller } from "./op.ts";
import { fingerprint } from "./asks.ts";
import { reserveSite } from "./release-store.ts";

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

export const audienceKey = (
  key: Uint8Array<ArrayBuffer>,
  caller: MemberId,
  roomId: RoomId,
  grants: unknown,
) => askBinding(key, "site.audience", { caller, roomId, grants });

export function dropAudience(graph: Graph, member: MemberId, room: RoomId, now: number) {
  const leaf = graph.members.get(member);
  if (leaf?.kind !== "leaf" || leaf.verifier !== "person" || !graph.rooms.has(room))
    throw new OpFailure("refused", "Sign in to drop a Site into an available Room.");
  return { identity: leaf.externalId, grants: effectiveAudience(graph, roomTarget(room), now).grants };
}

export function findDrop(sql: SqlStorage, member: MemberId, id: string) {
  return sql
    .exec<DropRow>("SELECT * FROM site_drops WHERE caller=? AND request_id=?", member, id)
    .toArray()[0];
}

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
    if (previous && previous.ask_id !== ask)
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
      card ? null : ask,
      releasePrincipal(graph, caller.memberId, binding),
    );
    if (card) reserveSite(sql, card);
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
