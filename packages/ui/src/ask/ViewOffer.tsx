import { isRecord, type ViewOffer as Offer } from "@kitshn/core/client";
import { isWanted, wantView, useUiPrefs } from "../lib/prefs.ts";
import { Switch } from "../primitives/Toggle.tsx";
import { plain } from "./RequestText.tsx";

/**
 * Whoever just said yes to a page with a view of kitshn can put that view into their own switch at once. A new page has no
 * card yet, so the switch waits for it.
 */
export function ViewOffer({ view }: { readonly view: Offer | undefined }) {
  const prefs = useUiPrefs();
  // A newer Worker can offer something that this screen does not know.
  if (!isRecord(view) || (!("cardId" in view) && !("roomId" in view))) return null;
  return (
    <Switch
      label={`Show ${plain(view.name)} in my views. This device only.`}
      checked={isWanted(prefs, view)}
      onChange={({ currentTarget: { checked } }) => wantView(view, checked)}
    />
  );
}
