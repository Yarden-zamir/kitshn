// The map says which command strangers can start with an upload, before somebody opens a Site to them (`access/signed-in`).
// The rule and the words are those of a request (`strangersStart` of the core).
import {
  STRANGERS,
  coversCard,
  openUploads,
  said,
  startSaid,
  strangersStart,
  type Card,
  type CardId,
  type Graph,
  type MachineName,
  type MemberId,
  type StartChange,
  type SubscriptionView,
} from "@kitshn/core/client";
import { createContext, use } from "react";
import { useLoad } from "../panels/load.tsx";
import type { EventsSource } from "./events.ts";

/** Where the forms read the handlers. null: a form outside of the map. */
export const Handlers = createContext<EventsSource | null>(null);

const THIS = { command: "this command", recipe: "this recipe function", op: "this operation" } as const;

/** What a handler in the Events of a card says while strangers can start it, or null. */
export function startedBy(graph: Graph, card: Card, { spec }: SubscriptionView, now: number): string | null {
  const start = strangersStart(graph, now, () => [spec]).find(({ cardId }) => cardId === card.id);
  return start === undefined ? null : `${STRANGERS[start.who]} can start ${THIS[spec.handler.kind]}.`;
}

/** The same before a change that somebody is about to make. */
export function UploadStarts(props: {
  readonly graph: Graph;
  readonly now: number;
  /** null: a change that opens nothing to strangers. */
  readonly change: StartChange | null;
  readonly lead?: string;
}) {
  const { graph, now, change } = props;
  const source = use(Handlers);
  return source === null || change === null || openUploads(graph, now, change).size === 0 ? null : (
    <Starts {...props} change={change} source={source} />
  );
}

const machineIn =
  (graph: Graph): MachineName =>
  (ref) => {
    const member = graph.members.get(ref as MemberId);
    const id = member?.kind === "leaf" ? member.externalId.split("/")[0]! : ref;
    const name = (member?.kind === "set" ? null : graph.cards.get(id as CardId)?.name) ?? member?.name;
    return name === undefined ? null : { name: said`${name}`, group: member?.kind === "set" };
  };

function Starts(props: {
  readonly graph: Graph;
  readonly now: number;
  readonly change: StartChange;
  readonly lead?: string;
  readonly source: EventsSource;
}) {
  const { graph, now, change, source } = props;
  const { state } = useLoad((call) => source.list(call), "");
  if (state.status === "loading")
    return (
      <p className="matrix-note" role="note">
        kitshn looks whether an upload to this Site starts a command.
      </p>
    );
  const read = state.status === "ready" ? state.data : null;
  const sites = [...openUploads(graph, now, change).keys()].flatMap((id) => graph.cards.get(id) ?? []);
  const locked = read?.locked?.some((subject) => sites.some((card) => coversCard(graph, card, subject)));
  const starts = strangersStart(
    graph,
    now,
    () => (read?.subscriptions ?? []).map(({ spec }) => spec),
    change,
  );
  const inRoom = "grant" in change && change.grant.targetKind === "room";
  const texts = starts.map(
    (start) =>
      startSaid(start, machineIn(graph), inRoom ? said`${graph.cards.get(start.cardId)?.name ?? ""}` : null)
        .text,
  );
  return (
    <>
      {[...new Set(texts)].map((text) => (
        <p key={text} className="everyone-danger" role="note">
          {props.lead} {text}
        </p>
      ))}
      {(read === null || locked === true) && (
        <p className="matrix-note" role="note">
          kitshn could not read whether an upload to this Site starts a command. Look at Events on the card.
        </p>
      )}
    </>
  );
}
