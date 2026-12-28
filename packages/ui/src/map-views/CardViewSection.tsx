// The view that a card brings, on the panel of the card: what it reads, what can leave it, and whether it is one of mine.
import type { Card, Graph } from "@kitshn/core/client";
import { writeUiPrefs, useUiPrefs } from "../lib/prefs.ts";
import { Button } from "../primitives/Button.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { cardFace } from "../rooms/face.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import "./card-view.css";
import { readsNothing, viewOfCard } from "./card-view.ts";

const SHOWN = 6;

export function CardViewSection({
  card,
  graph,
  snapshot,
  onOpen,
}: {
  readonly card: Card;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  /** Shows this view in place of the Map. */
  readonly onOpen: () => void;
}) {
  const { cardViews } = useUiPrefs();
  const of = viewOfCard(card, snapshot);
  if (of === null) return null;
  const { reads, loads, name, sends } = of;
  const rooms = reads.rooms.flatMap((id) => graph.rooms.get(id) ?? []);
  const inRooms = new Set(rooms.map(({ id }) => id));
  const names = [
    ...rooms.map((room) => room.name),
    ...reads.cards.flatMap((id) => {
      const each = graph.cards.get(id);
      return each && !inRooms.has(each.roomId) ? [cardFace(each).title] : [];
    }),
  ];
  const more = names.length - SHOWN;
  const mine = cardViews.includes(card.id);
  return (
    <section className="card-about card-view-section" aria-label="View of kitshn">
      <h3 className="label">View of kitshn</h3>
      <p>
        <strong>{name}</strong>{" "}
        {readsNothing(reads)
          ? `reads nothing that you see. To let it read a Room, share the Room with “View: ${name}”.`
          : `reads ${names.slice(0, SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}. It never reads what you do not see yourself, and it changes nothing.`}
      </p>
      <p className="muted">
        {sends} May load from other websites: {loads.length === 0 ? "none" : loads.join(", ")}.
      </p>
      <Switch
        label="In my views, next to Map and List. This device only."
        checked={mine}
        onChange={({ currentTarget: { checked } }) =>
          writeUiPrefs({
            cardViews: [...cardViews.filter((id) => id !== card.id), ...(checked ? [card.id] : [])],
          })
        }
      />
      {mine && (
        <Button size="sm" onClick={onOpen}>
          Open {name}
        </Button>
      )}
    </section>
  );
}
