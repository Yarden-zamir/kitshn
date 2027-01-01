// Library: every `file` and `site` card that the viewer reaches, searchable, with its address, Open, Delete files
// (the card stays) and Delete card (`card.delete`, which Undo brings back).
import { type CardId, type Graph, type OpResult, storageText } from "@kitshn/core/client";
import { resultNotice } from "../lib/plugin-op.ts";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, EntityText, type EntityNav } from "../rooms/EntityText.tsx";
import { lookName } from "../rooms/face.ts";
import { AddressPill } from "../viewers/AddressPill.tsx";
import { Loaded, messageOf, useLoad } from "./load.tsx";
import type { LibraryItem, PanelsSource } from "./source.ts";

export interface LibraryPanelProps {
  readonly source: PanelsSource;
  readonly graph?: Graph;
  readonly nav?: EntityNav;
  readonly onOpenCard: (cardId: CardId) => void;
  readonly deleteCard: (cardId: CardId) => Promise<OpResult<"card.delete">>;
  readonly onClose: () => void;
}

/** The delete that waits for a second press: the uploaded files only, or the whole card. */
type Confirm = { readonly id: CardId; readonly what: "files" | "card" };

export function LibraryPanel({ source, graph, nav, onOpenCard, deleteCard, onClose }: LibraryPanelProps) {
  const { state, reload } = useLoad(source.library);
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const needle = query.trim().toLowerCase();

  const remove = async (item: LibraryItem) => {
    setConfirm(null);
    try {
      await source.deleteFiles(item.id);
      setNotice(`Deleted the files of ${item.name}.`);
      reload();
    } catch (error) {
      setNotice(`Could not delete the files of ${item.name}: ${messageOf(error)}`);
    }
  };
  const removeCard = async (item: LibraryItem) => {
    setConfirm(null);
    let refusal: string | null;
    try {
      refusal = resultNotice(await deleteCard(item.id));
    } catch (error) {
      setNotice(`Could not delete ${item.name}: ${messageOf(error)}`);
      return;
    }
    setNotice(refusal ?? `Deleted ${item.name}. Undo brings it back.`);
    if (refusal === null) reload();
  };

  return (
    <OverlayPanel heading="Library" onClose={onClose}>
      <div className="ops-panel">
        <input
          className="field"
          type="search"
          aria-label="Search the Library"
          placeholder="Search files and sites…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {notice !== null && (
          <p className="panel-note" role="status">
            <EntityText text={notice} graph={graph ?? null} nav={nav} />
          </p>
        )}
        <Loaded state={state} what="the Library" onRetry={reload}>
          {(items) => {
            const shown = items.filter((item) =>
              `${item.name} ${lookName(item.look)} ${item.url ?? ""}`.toLowerCase().includes(needle),
            );
            return shown.length === 0 ? (
              <p className="muted">No file or site matches.</p>
            ) : (
              <ul className="ops-list" aria-label="Files and sites">
                {shown.map((item) => {
                  const card = graph?.cards.get(item.id);
                  return (
                    <li key={item.id} className="ops-item ops-item-wide" aria-label={item.name}>
                      <div className="ops-row">
                        <span className="grow clip">
                          {card ? (
                            <CardChip card={card} nav={nav ?? { onOpenCard }} />
                          ) : (
                            <strong className="clip">{item.name}</strong>
                          )}
                        </span>
                        <Tag>{lookName(item.look)}</Tag>
                        {item.public && <Tag tone="green">PUBLIC</Tag>}
                        {item.size !== null && <span className="muted mono">{storageText(item.size)}</span>}
                      </div>
                      {item.url !== null && <AddressPill address={item.url} status="online" />}
                      <div className="ops-row">
                        <Button size="sm" onClick={() => onOpenCard(item.id)}>
                          Open
                        </Button>
                        {confirm?.id === item.id ? (
                          <>
                            <span className="muted">
                              {confirm.what === "files"
                                ? `Delete every file of ${item.name}?`
                                : `Delete the card ${item.name}?`}
                            </span>
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() =>
                                void (confirm.what === "files" ? remove(item) : removeCard(item))
                              }
                            >
                              {confirm.what === "files" ? "Delete files" : "Delete card"}
                            </Button>
                            <Button size="sm" onClick={() => setConfirm(null)}>
                              Keep
                            </Button>
                          </>
                        ) : (
                          <>
                            {item.ownFiles && (
                              <Button size="sm" onClick={() => setConfirm({ id: item.id, what: "files" })}>
                                Delete files…
                              </Button>
                            )}
                            <Button size="sm" onClick={() => setConfirm({ id: item.id, what: "card" })}>
                              Delete card…
                            </Button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            );
          }}
        </Loaded>
      </div>
    </OverlayPanel>
  );
}
