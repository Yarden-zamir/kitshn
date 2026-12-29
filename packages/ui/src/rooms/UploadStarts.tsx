// The map says which command strangers can start with an upload or a new row, before somebody opens a Site to them (`access/signed-in`).
// The rule and the words are those of a request (`strangersStart` of the core).
import {
  STRANGERS,
  coversCard,
  limitsSaid,
  machineNames,
  opensDoors,
  said,
  startSaid,
  strangersStart,
  unlimitedSaid,
  type Card,
  type Graph,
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

interface Change {
  readonly graph: Graph;
  readonly now: number;
  readonly change: StartChange;
  readonly lead?: string;
}
/** The same before a change that somebody is about to make. `change` is null when it opens nothing to strangers. */
export function UploadStarts({
  change,
  ...rest
}: Omit<Change, "change"> & { readonly change: StartChange | null }) {
  const source = use(Handlers);
  if (change === null) return null;
  return (
    <>
      {source !== null && opensDoors(rest.graph, rest.now, change).size > 0 && (
        <Starts {...rest} change={change} source={source} />
      )}
      <UnlimitedUploads {...rest} change={change} />
      <VisitorWrites {...rest} change={change} />
    </>
  );
}

const nameIn = (all: ReadonlyMap<string, { readonly name: string }>) => (id: string) => {
  const name = all.get(id)?.name;
  return name === undefined ? null : said`${name}`;
};
/** The name of a card, where the reader cannot tell which Site it is. */
const siteIn = (graph: Graph, change: StartChange) =>
  "grant" in change && change.grant.targetKind === "room" ? nameIn(graph.cards) : () => null;

const Dangers = ({
  texts,
  lead,
}: {
  readonly texts: readonly string[];
  readonly lead?: string | undefined;
}) =>
  [...new Set(texts)].map((text) => (
    <p key={text} className="everyone-danger" role="note">
      {lead} {text}
    </p>
  ));

/** That strangers can fill a Site, because nothing limits all its uploads together. */
export const UnlimitedUploads = ({ graph, now, change, lead }: Change) => (
  <Dangers
    lead={lead}
    texts={unlimitedSaid(graph, now, change, siteIn(graph, change)).map(({ text }) => text)}
  />
);

/** How much strangers can write to a Site that a change first opens to them. */
const VisitorWrites = ({ graph, now, change, lead }: Change) =>
  limitsSaid(graph, now, change, siteIn(graph, change)).map(({ text }) => (
    <p key={text} className="matrix-note" role="note">
      {lead} {text}
    </p>
  ));

function Starts(props: Change & { readonly source: EventsSource }) {
  const { graph, now, change, source } = props;
  const { state } = useLoad((call) => source.list(call), "");
  if (state.status === "loading")
    return (
      <p className="matrix-note" role="note">
        kitshn looks whether an upload or a new row of this Site starts a command.
      </p>
    );
  const read = state.status === "ready" ? state.data : null;
  const sites = [...opensDoors(graph, now, change)].flatMap((id) => graph.cards.get(id) ?? []);
  const locked = read?.locked?.some((subject) => sites.some((card) => coversCard(graph, card, subject)));
  const starts = strangersStart(
    graph,
    now,
    () => (read?.subscriptions ?? []).map(({ spec }) => spec),
    change,
  );
  const machine = machineNames(graph, nameIn(graph.cards), nameIn(graph.members));
  const siteOf = siteIn(graph, change);
  const texts = starts.map((start) => startSaid(start, machine, siteOf(start.cardId)).text);
  return (
    <>
      <Dangers texts={texts} lead={props.lead} />
      {(read === null || locked === true) && (
        <p className="matrix-note" role="note">
          kitshn could not read whether an upload or a new row of this Site starts a command. Look at Events
          on the card.
        </p>
      )}
    </>
  );
}
