// A command and all that opens for an hour are approved for the computer that their machine was when somebody asked. The page says
// the name of the machine, and people mean that computer. After a new join code nobody knows whether it is the same one,
// so whatever waits ends, and the same call asks again.
import { lastsAnHour, machinePlace, type CardId, type Graph, type MemberId } from "@kitshn/core";
import * as store from "../db/store.ts";
import { endOf } from "./ask-state.ts";
import { decodeSpec, encodeSpec, type AskSpec } from "./asks.ts";
import { placeMachines } from "./connect.ts";
import { cardTitle } from "./graph.ts";
import { changeReference, operationReference } from "./operation-references.ts";
import { isPress } from "./run-restarts.ts";

/** The computer that is this machine now, for a request. undefined: none is, as after Cut off. */
export function computerOf(graph: Graph, placeId: CardId): AskSpec["computer"] {
  const client = placeMachines(graph).get(placeId)?.clientId;
  return client === undefined ? undefined : { placeId, client };
}
/** The same for what opens for an hour, on the machine of its card. A command names its machine itself. */
export function computerForAnHour(graph: Graph, op: string, requirements: AskSpec["requirements"]) {
  if (!lastsAnHour(op)) return undefined;
  const target = requirements.find(({ targetKind }) => targetKind === "card")?.targetId;
  const card = target === undefined ? undefined : graph.cards.get(target as CardId);
  const placeId = card ? machinePlace(card) : null;
  return placeId === null ? undefined : computerOf(graph, placeId);
}

/**
 * Says that somebody connected the machine again since the request. null: nobody did, no computer is there now, or the
 * request is from before kitshn kept this.
 */
export function connectedAgain(
  graph: Graph,
  spec: Pick<AskSpec, "requirements"> & { readonly computer?: AskSpec["computer"] | undefined },
) {
  const asked = spec.computer;
  const now = asked && computerOf(graph, asked.placeId as CardId);
  if (!now || now.client === asked.client) return null;
  const target = spec.requirements.find(({ targetKind }) => targetKind === "card")?.targetId;
  const card = target === undefined ? undefined : graph.cards.get(target as CardId);
  const name = card ? cardTitle(card) : asked.placeId;
  // Whoever reads this may not see the machine of an app.
  return `${target === asked.placeId ? name : `The machine of ${name}`} was connected again since.`;
}

/** Why this request to one person or to several ends for that, and what to do about it. null: it does not. */
export function requestEnds(sql: SqlStorage, graph: Graph, request: string): string | null {
  const ask = store.getAsk(sql, request);
  const spec = ask ? decodeSpec(ask.spec) : operationReference(sql, request)?.review.spec;
  const why = spec?.computer ? connectedAgain(graph, spec) : null;
  return why === null ? null : `${why} ${isPress(sql, request) ? "Press the button" : "Send it"} again.`;
}

/**
 * Runs when a request to several people closes, and keeps the reason. Whatever changes later, its page says the same. A
 * Pause and an answer have words of their own.
 */
export function keepReason(sql: SqlStorage, graph: Graph, request: string): void {
  const [row] = sql
    .exec(
      "SELECT 1 FROM request_parents WHERE id=? AND closed='stale' AND json_type(frozen,'$.endedByPause') IS NULL",
      request,
    )
    .toArray();
  const why = row ? requestEnds(sql, graph, request) : null;
  if (why !== null) changeReference(sql, request, "json_set(projection,'$.why',?)", why);
}

/** The same for one person. Nobody writes when such a request ends, so this holds as long as nothing else ends it too. */
export function askReason(sql: SqlStorage, graph: Graph, ask: store.Ask, now: number): string | null {
  const { why, computer, ...rest } = decodeSpec(ask.spec);
  if (why !== undefined) return why;
  if (!computer || endOf(sql, graph, ask, decodeSpec(ask.spec), now, true) !== "changed") return null;
  const others = endOf(sql, graph, { ...ask, spec: encodeSpec(rest) }, rest, now, true);
  return others === null ? requestEnds(sql, graph, ask.id) : null;
}
/** The same call asks again, so its older requests end for good. */
export function keepAskReasons(
  sql: SqlStorage,
  graph: Graph,
  { caller, op, argsHash }: { readonly caller: MemberId; readonly op: string; readonly argsHash: string },
  now: number,
): void {
  const ids = sql
    .exec<{ id: string }>(
      `SELECT id FROM asks WHERE caller=? AND shape=? AND args_hash=? AND state IN ('pending','approved')
        AND json_extract(spec,'$.newer') IS NULL AND json_extract(spec,'$.usedAt') IS NULL`,
      caller,
      op,
      argsHash,
    )
    .toArray();
  for (const { id } of ids) {
    const why = askReason(sql, graph, store.getAsk(sql, id)!, now);
    if (why !== null) sql.exec("UPDATE asks SET spec=json_set(spec,'$.why',?) WHERE id=?", why, id);
  }
}
