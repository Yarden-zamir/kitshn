// `access/signed-in`: an upload can start a command on a machine (`site.uploaded`). A Site that anyone who signs in may
// use lets strangers upload, so the forms say that before somebody opens it.
import {
  KERNEL_SETS,
  atLeast,
  signedInLevel,
  type Card,
  type Graph,
  type Level,
  type MemberId,
  type SubscriptionView,
  type Wire,
} from "@kitshn/core/client";
import { createContext, use } from "react";
import { useLoad } from "../panels/load.tsx";
import { activeOf } from "../viewers/active-site.ts";
import { cardEvents, handlerText, runOnText, type EventsSource } from "./events.ts";

/** Where the forms read the handlers of a card. null: a form outside of the map. */
export const Handlers = createContext<EventsSource | null>(null);

const THIS = { command: "this command", recipe: "this recipe function", op: "this operation" } as const;
const startsText = ({ spec }: SubscriptionView) =>
  `Anyone who signs in can start ${THIS[spec.handler.kind]}.`;

const takesUploads = (card: Card, level: Level | null): boolean => {
  const { uploads } = activeOf(card);
  return uploads?.enabled === true && level !== null && atLeast(level, uploads.create ?? "use");
};

/** What a handler in the Events of a card says while strangers can start it, or null. */
export const strangersStart = (
  graph: Graph,
  card: Card,
  subscription: SubscriptionView,
  now: number,
): string | null =>
  subscription.spec.on === "site.uploaded" && takesUploads(card, signedInLevel(graph, card.id, now))
    ? startsText(subscription)
    : null;

/** The same in the form of a Wire, before it is there. */
export function UploadStarts(props: {
  readonly graph: Graph;
  readonly target: Pick<Wire, "targetKind" | "targetId">;
  readonly who: MemberId | null;
  readonly level: Level;
}) {
  const { graph, target, who, level } = props;
  const source = use(Handlers);
  const card = target.targetKind === "card" ? graph.cards.get(target.targetId as Card["id"]) : undefined;
  return source !== null &&
    card !== undefined &&
    who === KERNEL_SETS.signedIn.id &&
    takesUploads(card, level) ? (
    <Starts graph={graph} card={card} source={source} />
  ) : null;
}

function Starts({ graph, card, source }: { graph: Graph; card: Card; source: EventsSource }) {
  const { state } = useLoad((call) => source.list(call), card.id);
  if (state.status === "loading")
    return (
      <p className="matrix-note" role="note">
        kitshn looks whether an upload to this Site starts a command.
      </p>
    );
  const events = state.status === "ready" ? cardEvents(graph, card, state.data) : null;
  const handlers = events?.subscriptions.filter(({ spec }) => spec.on === "site.uploaded") ?? [];
  return (
    <>
      {handlers.map((handler) => (
        <div key={handler.id} className="everyone-danger" role="note">
          {startsText(handler)}
          <div className="mono">{handlerText(handler)}</div>
          <div>{`on ${runOnText(graph, handler)}`}</div>
        </div>
      ))}
      {(events === null || events.locked) && (
        <p className="matrix-note" role="note">
          kitshn could not read whether an upload to this Site starts a command. Look at Events on the card.
        </p>
      )}
    </>
  );
}
