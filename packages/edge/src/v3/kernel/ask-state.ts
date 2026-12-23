// Where a request stands now. The row says what was answered. Whether anybody can still approve it depends on the map:
// a request decides on what its page shows, so it ends when that is another one. Nobody writes that into the row, so a
// read never costs a write, and the row keeps only the way to the request that took its place (`AskSpec.newer`).
import {
  EVERYONE_MEMBER_ID,
  GraphError,
  MissingError,
  type AskId,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import * as store from "../db/store.ts";
import { answersAsk, decodeSpec, pendingAsks, reviewKey, type AskSpec } from "./asks.ts";
import {
  OpFailure,
  approvalLapsed,
  changedFile,
  checkShare,
  requesterStillAsks,
  validateRequestedWire,
} from "./op.ts";
import { clientStands } from "./client-grants.ts";
import { fittingPlaces } from "./placement.ts";
import { activeSiteRevision } from "./release-store.ts";

/** `changed`: what it decides on is another one, so the same call makes a new request. `time`: it waited too long. */
export type Ended = "changed" | "time";

/** What a check throws when the map no longer holds a part of the call. */
export const isGone = (error: unknown) =>
  error instanceof MissingError || error instanceof OpFailure || error instanceof GraphError;

/** Why no answer and no approval of this request leads to its call any more, or null while one can. */
export function endOf(
  sql: SqlStorage,
  graph: Graph,
  ask: store.Ask,
  spec: AskSpec,
  now: number,
): Ended | null {
  if (spec.newer !== undefined) return "changed";
  if (ask.state === "expired") return "time";
  if (ask.state === "denied") return null;
  const version = () =>
    spec.release !== undefined && activeSiteRevision(sql, spec.release.cardId) !== spec.release.live;
  try {
    if (ask.state === "approved")
      return usable(sql, ask, spec, now) &&
        (version() || changedFile(sql, graph, ask, spec, now) || approvalLapsed(graph, ask, spec, now))
        ? "changed"
        : null;
    if (ask.expiresAt <= now) return "time";
    // A request from before kitshn kept its review.
    if (spec.review === undefined) return null;
    const ends = [spec.requestedWire?.endsAt, spec.share?.endsAt].find((at) => at != null);
    if (ends !== undefined && ends <= now) return "time";
    if (spec.requestedWire) validateRequestedWire(graph, spec.requestedWire, now);
    if (spec.share) checkShare(graph, spec.share, now);
    if (
      version() ||
      changedFile(sql, graph, ask, spec, now) ||
      spec.review !== reviewKey(graph, ask, spec, now) ||
      (spec.client !== undefined && !clientStands(sql, graph, spec.client.id, now)) ||
      (!requesterStillAsks(graph, ask, spec, now, now) && !waitsForMachine(graph, spec))
    )
      return "changed";
    // An approval that starts the call itself uses the login that the caller had then.
    return (spec.run || spec.client) && !requesterStillAsks(graph, ask, spec, now) ? "time" : null;
  } catch (error) {
    if (isGone(error)) return "changed";
    throw error;
  }
}

/** A new app that no machine fits yet. Its page says how to add one, and then goes on. */
const waitsForMachine = (graph: Graph, { newApp, placeCriteria }: AskSpec) =>
  newApp !== undefined &&
  placeCriteria !== undefined &&
  fittingPlaces(graph, placeCriteria, () => ({ online: false, version: null, os: null })).length === 0;

/** A one-time approval that waits for its call. A release that started on it says itself how far it got. */
const usable = (sql: SqlStorage, ask: store.Ask, spec: AskSpec, now: number) =>
  spec.answer?.duration === "once" &&
  spec.usedAt === null &&
  !spec.revoked &&
  !spec.superseded &&
  !spec.run &&
  !spec.client &&
  ask.expiresAt > now &&
  !releaseOf(sql, ask);

/** Whether a release started on this approval. */
export const releaseOf = (sql: SqlStorage, ask: Pick<store.Ask, "id" | "caller" | "shape">): boolean =>
  ask.shape === "release.deploy" &&
  sql
    .exec(
      "SELECT 1 FROM site_releases WHERE caller=? AND json_extract(plan,'$.approvalId')=? LIMIT 1",
      ask.caller,
      ask.id,
    )
    .toArray().length > 0;

/** The state that a reader sees. An approval that no longer runs its call reads as expired. */
export const askState = (sql: SqlStorage, graph: Graph, ask: store.Ask, now: number): store.Ask["state"] =>
  endOf(sql, graph, ask, decodeSpec(ask.spec), now) === null ? ask.state : "expired";

const open = (sql: SqlStorage, graph: Graph, now: number, of: (ask: store.Ask) => boolean) =>
  pendingAsks(sql, now).filter((ask) => of(ask) && askState(sql, graph, ask, now) === "pending");

/** The pending Asks that this viewer can answer: the queue of the Approval UI and the count of `/api/state`. */
export const answerableAsks = (sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): store.Ask[] =>
  open(sql, graph, now, (ask) => ask.caller !== viewer && answersAsk(graph, ask, viewer, now));

/**
 * The viewer's own pending Asks, for `/api/asks/mine` and `state.read`. Every visitor with no login shares
 * `everyone`, so none of them owns the Asks of `everyone`.
 */
export const callerAsks = (sql: SqlStorage, graph: Graph, viewer: MemberId, now: number): store.Ask[] =>
  viewer === EVERYONE_MEMBER_ID ? [] : open(sql, graph, now, (ask) => ask.caller === viewer);

/** The request that took the place of this one, and of each one after it, or null. */
export function followed(sql: SqlStorage, spec: Pick<AskSpec, "newer">): store.Ask | null {
  let last: store.Ask | null = null;
  for (let id = spec.newer; id !== undefined;) {
    const next = store.getAsk(sql, id);
    if (next === null) break;
    last = next;
    id = decodeSpec(next.spec).newer;
  }
  return last;
}

/** Whether `to` took the place of `from` before anybody approved that. */
export function replacedBy(sql: SqlStorage, from: string, to: string): boolean {
  for (let id: string | undefined = from; id !== undefined;) {
    const ask = store.getAsk(sql, id as AskId);
    if (ask?.state !== "expired") return false;
    id = decodeSpec(ask.spec).newer;
    if (id === to) return true;
  }
  return false;
}
