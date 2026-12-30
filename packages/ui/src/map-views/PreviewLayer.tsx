// The previews that a view asked for (`show-previews`). The page of a view cannot show them itself: the website behind a
// card needs the login of the person. kitshn draws them over the view, and a press goes through them to it.
import type { ViewAsk, ViewState } from "@kitshn/core/client";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { CardPreview } from "../rooms/CardPreview.tsx";

export type PlacedPreviews = Extract<ViewAsk, { readonly ask: "show-previews" }>["previews"];

const boxOf = ({ x, y, width, height }: PlacedPreviews[number]["at"]): CSSProperties => ({
  left: x,
  top: y,
  width,
  height,
});

/** `state`: what the view reads now. A card that it does not read any more has no preview here either. */
export function PreviewLayer({
  previews,
  state: { cards, facts },
  over,
}: {
  readonly previews: PlacedPreviews;
  readonly state: Pick<ViewState, "cards" | "facts">;
  /** The box of the view, which no preview leaves. */
  readonly over: Element;
}) {
  const known = new Map(cards.map((card) => [card.id, card]));
  // A card has one place, the last that the view says.
  const placed = new Map(previews.map((each) => [each.cardId, each]));
  return createPortal(
    <div className="preview-layer" aria-hidden="true">
      {[...placed.values()].map(({ cardId, at, within = at }) => {
        const card = known.get(cardId);
        const page = facts.pages[cardId];
        if (!card?.preview || !page) return null;
        return (
          <div key={cardId} style={boxOf(within)}>
            <div style={boxOf({ ...at, x: at.x - within.x, y: at.y - within.y })}>
              <CardPreview shows={card.preview} page={page} title={card.name} />
            </div>
          </div>
        );
      })}
    </div>,
    over,
  );
}
