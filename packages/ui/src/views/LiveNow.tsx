// "Live now" of Activity: one row per app with the place it runs on, and a pill only when something is off. Restart,
// Rollback and Redeploy stay on the card, which the details open.
import type { CardHealth, CardId, Graph, MemberId } from "@kitshn/core/client";
import type { HistoryItem } from "@kitshn/core/history";
import { useContext, useState } from "react";
import type { KernelState } from "../lib/kernel.ts";
import { fullTime } from "../panels/history.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { Placements } from "../rooms/placement.ts";
import { AskAction } from "./AskAction.tsx";
import { liveApps, siteRecoveryCommand, type LiveApp } from "./releases.ts";
import { Facts, Row } from "./Row.tsx";

/** The list shows this many apps until somebody opens the rest; the ones with something off come first. */
const LIVE_ROWS = 5;

export interface LiveNowProps {
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  /** The deploy entries that Activity loaded. */
  readonly items: readonly HistoryItem[];
  readonly cardHealth: Readonly<Record<string, CardHealth>>;
  readonly siteReleases: KernelState["siteReleases"];
  readonly cardId: CardId | null;
  readonly nav: EntityNav;
}

export function LiveNow(props: LiveNowProps) {
  const { graph, items, cardHealth, siteReleases, cardId } = props;
  const [all, setAll] = useState(false);
  const placements = useContext(Placements);
  const apps = liveApps(graph, items, cardHealth, siteReleases, placements).filter(
    ({ card }) => cardId === null || card.id === cardId,
  );
  if (apps.length === 0) return null;
  return (
    <section aria-labelledby="live-now">
      <h2 id="live-now" className="row-list-head">
        Live now
      </h2>
      <ul className="rows">
        {(all ? apps : apps.slice(0, LIVE_ROWS)).map((app) => (
          <AppRow key={app.card.id} {...props} app={app} />
        ))}
      </ul>
      {apps.length > LIVE_ROWS && (
        <Button size="sm" className="rows-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${apps.length - LIVE_ROWS} more`}
        </Button>
      )}
    </section>
  );
}

function AppRow({ app, graph, viewer, now, nav }: LiveNowProps & { readonly app: LiveApp }) {
  const { card, site, deploy, waiting, off } = app;
  const [open, setOpen] = useState(false);
  const placements = useContext(Placements);
  const last = placements?.[card.id]?.lastDeploy ?? card.placeId;
  const place = last ? graph.cards.get(last as CardId) : undefined;
  const where = place === undefined ? "" : ` on ${cardFace(place).title}`;
  const command = site === null ? null : siteRecoveryCommand(card.id, site);
  return (
    <Row
      icon="cloud"
      tone={off?.tone ?? (site === null && deploy === null ? "stone" : "green")}
      name={cardFace(card).title}
      text={
        app.down ? `Down${where}` : site === null && deploy === null ? "No version reported" : `Live${where}`
      }
      pill={off && <Tag tone={off.tone}>{off.label}</Tag>}
      at={deploy?.at ?? null}
      now={now}
      open={open}
      onToggle={() => setOpen(!open)}
      action={waiting ? <AskAction item={waiting} graph={graph} viewer={viewer} /> : undefined}
    >
      {off !== null && <p>{off.text}</p>}
      {command !== null && (
        <p>
          To finish it from a terminal: <code>{command}</code>{" "}
          <CopyButton text={command} label="Copy the command" />
        </p>
      )}
      <Facts
        facts={[
          ...(site === null ? [] : [["Version", site.revision] as const]),
          ...(site === null || site.active === site.revision
            ? []
            : [["Live version", site.active ?? "None"] as const]),
          ...(site !== null || deploy === null
            ? []
            : ([
                ["Version", deploy.activeRelease],
                ["Commit", deploy.commit ?? "Unknown"],
                ["Since", fullTime(deploy.at)],
                ["Strategy", deploy.strategy],
                ["Kept for a rollback", deploy.retainedReleases.join(", ") || "None"],
              ] as const)),
        ]}
      />
      <div className="row-buttons">
        <Button size="sm" variant="primary" onClick={() => nav.onOpenCard?.(card.id)}>
          Open card
        </Button>
      </div>
    </Row>
  );
}
