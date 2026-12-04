// History (admin): the newest changes first, a search over their text, a filter by card, and one-click Undo.
import type { CardId, Graph, OpResult } from "@kitshn/core/client";
import { useRef, useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { MenuPopover, type MenuAnchor } from "../primitives/Menu.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { ChangeSummary, EntityText, formatChangeText, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import type { PanelsSource } from "./source.ts";

export interface HistoryPanelProps {
  readonly source: PanelsSource;
  readonly graph: Graph;
  readonly undo: (changeId: string) => Promise<OpResult<"change.undo">>;
  /** Points the map at a card. */
  readonly onShowCard: (cardId: CardId) => void;
  readonly nav?: EntityNav;
  readonly onClose: () => void;
}

export function HistoryPanel({ source, graph, undo, onShowCard, nav, onClose }: HistoryPanelProps) {
  const [query, setQuery] = useState("");
  const [cardId, setCardId] = useState<CardId | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const filter = useRef<HTMLButtonElement>(null);
  const { state, reload } = useLoad(() => source.changes(cardId), cardId ?? "");
  const card = cardId === null ? undefined : graph.cards.get(cardId);
  const needle = query.trim().toLowerCase();

  const undoOne = async (changeId: string) => {
    try {
      const result = await undo(changeId);
      setNotice(resultNotice(result));
      reload();
    } catch (error) {
      setNotice(messageOf(error));
    }
  };

  return (
    <OverlayPanel heading="History" onClose={onClose}>
      <div className="ops-panel">
        <div className="ops-row">
          <input
            className="field grow"
            type="search"
            aria-label="Search History"
            placeholder="Search changes…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Button
            ref={filter}
            size="sm"
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={() => {
              const rect = filter.current?.getBoundingClientRect();
              setMenu(menu || !rect ? null : { x: rect.left, y: rect.bottom + 4 });
            }}
          >
            Card: {card ? cardFace(card).title : "all"} ▾
          </Button>
        </div>
        {card && (
          <div className="ops-row">
            <Button size="sm" onClick={() => onShowCard(card.id)}>
              Show {cardFace(card).title} on map
            </Button>
            <Button size="sm" onClick={() => setCardId(null)}>
              Clear filter
            </Button>
          </div>
        )}
        {notice !== null && (
          <p className="panel-note" role="alert">
            <EntityText text={notice} graph={graph} nav={nav} />
          </p>
        )}
        <Loaded state={state} what="the History" onRetry={reload}>
          {(changes) => {
            const shown = changes.filter((change) =>
              `${change.summary} ${formatChangeText(change.summary, graph)} ${change.memberName}`
                .toLowerCase()
                .includes(needle),
            );
            return shown.length === 0 ? (
              <p className="muted">No change matches.</p>
            ) : (
              <ul className="ops-list" aria-label="Changes">
                {shown.map((change) => {
                  const label = formatChangeText(change.summary, graph);
                  return (
                    <li key={change.id} className="ops-item" aria-label={label}>
                      <div className="ops-item-main">
                        <ChangeSummary summary={change.summary} graph={graph} nav={nav} />
                        <span className="muted ops-meta">
                          {change.memberName} · {when(change.at)}
                        </span>
                      </div>
                      {change.undoes !== null && <Tag tone="violet">UNDO</Tag>}
                      {change.undoneBy !== null ? (
                        <Tag tone="stone">UNDONE</Tag>
                      ) : (
                        <Button
                          size="sm"
                          aria-label={`Undo ${label}`}
                          onClick={() => void undoOne(change.id)}
                        >
                          Undo
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            );
          }}
        </Loaded>
      </div>
      {menu && (
        <MenuPopover
          label="Filter by card"
          anchor={menu}
          opener={filter}
          onClose={(refocus) => {
            setMenu(null);
            if (refocus) filter.current?.focus();
          }}
          items={[
            { id: "all", label: "All cards", onSelect: () => setCardId(null) },
            ...[...graph.cards.values()].map((each) => ({
              id: each.id,
              label: cardFace(each).title,
              onSelect: () => setCardId(each.id),
            })),
          ]}
        />
      )}
    </OverlayPanel>
  );
}
