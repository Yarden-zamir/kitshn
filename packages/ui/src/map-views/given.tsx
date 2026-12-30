// What a view of kitshn builds from its state, so the tiles, chips and marks that it shares with the panels read the state
// of the view and not the page around it.
import type { ViewFacts, ViewSettings, ViewState } from "@kitshn/core/client";
import { useMemo, type ReactNode } from "react";
import { MachineBadges } from "../panels/Connection.tsx";
import { TilePrefs } from "../lib/prefs.ts";
import { RoomColors } from "../rooms/EntityText.tsx";
import type { GateOptions } from "../rooms/impact.ts";
import { roomColors } from "../rooms/model.ts";
import { Placements } from "../rooms/placement.ts";
import { EmptySites, SiteReleases } from "../rooms/site-face.ts";

/** How the one rule works out a "no" from the facts of a view. */
export const gateOptionsIn = ({ facts, paused }: Pick<ViewState, "facts" | "paused">): GateOptions => ({
  complete: facts.complete,
  pauseMode: paused ?? "off",
  approvers: facts.approvers,
  looks: facts.looks,
});

export function Given({
  facts,
  settings,
  children,
}: {
  readonly facts: ViewFacts;
  readonly settings: ViewSettings;
  readonly children: ReactNode;
}) {
  const colors = useMemo(() => roomColors(facts.graph), [facts.graph]);
  return (
    <TilePrefs value={settings}>
      <MachineBadges badges={facts.machines}>
        <RoomColors value={colors}>
          <Placements value={facts.placements}>
            <SiteReleases value={facts.releases}>
              <EmptySites value={facts.emptySites}>{children}</EmptySites>
            </SiteReleases>
          </Placements>
        </RoomColors>
      </MachineBadges>
    </TilePrefs>
  );
}
