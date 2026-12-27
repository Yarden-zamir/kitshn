// A command is approved for the computer that its machine was when somebody asked. Its page says the name of the machine,
// and people mean that computer. Another one that takes its place by a new join code gets a request of its own.
import type { AskId, CardId, Graph } from "@kitshn/core";
import * as store from "../db/store.ts";
import { cardTitle } from "./graph.ts";
import { decodeSpec, type AskSpec } from "./asks.ts";
import { placeMachines } from "./connect.ts";
import { operationReference } from "./operation-references.ts";

/** The computer that is this machine now, for the request of a command. undefined: none is, as after Cut off. */
export function computerOf(graph: Graph, placeId: CardId): AskSpec["computer"] {
  const client = placeMachines(graph).get(placeId)?.clientId;
  return client === undefined ? undefined : { placeId, client };
}

/**
 * Says that another computer took the place of the machine since somebody asked. null: it is the same one, none is
 * there, or the request is from before kitshn kept this.
 */
export function anotherComputer(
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
  return `${target === asked.placeId ? name : `The machine of ${name}`} is another computer now.`;
}

/** The same for a request to one person or to several, and what to do about it. */
export function requestComputer(
  sql: SqlStorage,
  graph: Graph,
  request: string,
  again: "Send it" | "Press the button" = "Send it",
) {
  const ask = store.getAsk(sql, request as AskId);
  const spec = ask ? decodeSpec(ask.spec) : operationReference(sql, request)?.review.spec;
  const other = spec ? anotherComputer(graph, spec) : null;
  return other === null ? null : `${other} ${again} again.`;
}
