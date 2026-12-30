// What a view of kitshn builds from its state, so the tiles, chips and marks that it shares with the panels read the state
// of the view and not the page around it.
import type { CardId, ViewState } from "@kitshn/core/client";
import { useMemo, type ReactNode } from "react";
import { CardLevels, type CardLevel } from "../rooms/card-level.ts";
import { MachineBadges } from "../panels/Connection.tsx";
import { TilePrefs } from "../lib/prefs.ts";
import { RoomColors } from "../rooms/EntityText.tsx";
import type { GateOptions } from "../rooms/impact.ts";
import { roomColors } from "../rooms/model.ts";
import { EmptySites, SiteReleases } from "../rooms/site-face.ts";

/** How the one rule works out a "no" from the facts of a view. */
export const gateOptionsIn = ({ facts, paused }: Pick<ViewState, "facts" | "paused">): GateOptions => ({
  complete: facts.complete,
  pauseMode: paused ?? "off",
  approvers: facts.approvers,
  looks: facts.looks,
});

export function Given({ state, children }: { readonly state: ViewState; readonly children: ReactNode }) {
  const { facts, settings, cards } = state;
  // The tiles are memoized. The same levels keep the same map, so only a change of one draws them again.
  const levelKey = JSON.stringify(
    cards.map(({ id, health, wrong, advice }) => [id, { level: health, words: wrong, advice }]),
  );
  const levels = useMemo(() => new Map(JSON.parse(levelKey) as [CardId, CardLevel][]), [levelKey]);
  const colors = useMemo(() => roomColors(facts.graph), [facts.graph]);
  return (
    <TilePrefs value={settings}>
      <MachineBadges badges={facts.machines}>
        <RoomColors value={colors}>
          <CardLevels value={levels}>
            <SiteReleases value={facts.releases}>
              <EmptySites value={facts.emptySites}>{children}</EmptySites>
            </SiteReleases>
          </CardLevels>
        </RoomColors>
      </MachineBadges>
    </TilePrefs>
  );
}
