// Library: every `file` and `site` card that the viewer reaches, searchable, with its address, Open and Delete files.
import type { CardId } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { AddressPill } from "../viewers/AddressPill.tsx";
import { formatBytes } from "../viewers/FileViewer.tsx";
import { Loaded, messageOf, useLoad } from "./load.tsx";
import type { LibraryItem, PanelsSource } from "./source.ts";

export interface LibraryPanelProps {
  readonly source: PanelsSource;
  readonly onOpenCard: (cardId: CardId) => void;
  readonly onClose: () => void;
}

export function LibraryPanel({ source, onOpenCard, onClose }: LibraryPanelProps) {
  const { state, reload } = useLoad(source.library);
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<CardId | null>(null);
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
            {notice}
          </p>
        )}
        <Loaded state={state} what="the Library" onRetry={reload}>
          {(items) => {
            const shown = items.filter((item) =>
              `${item.name} ${item.kind} ${item.url ?? ""}`.toLowerCase().includes(needle),
            );
            return shown.length === 0 ? (
              <p className="muted">No file or site matches.</p>
            ) : (
              <ul className="ops-list" aria-label="Files and sites">
                {shown.map((item) => (
                  <li key={item.id} className="ops-item ops-item-wide" aria-label={item.name}>
                    <div className="ops-row">
                      <strong className="grow clip">{item.name}</strong>
                      <Tag>{item.kind}</Tag>
                      {item.public && <Tag tone="accent">PUBLIC</Tag>}
                      {item.size !== null && <span className="muted mono">{formatBytes(item.size)}</span>}
                    </div>
                    {item.url !== null && <AddressPill address={item.url} status="online" />}
                    <div className="ops-row">
                      <Button size="sm" onClick={() => onOpenCard(item.id)}>
                        Open
                      </Button>
                      {confirm === item.id ? (
                        <>
                          <span className="muted">Delete every file of {item.name}?</span>
                          <Button size="sm" variant="danger" onClick={() => void remove(item)}>
                            Delete files
                          </Button>
                          <Button size="sm" onClick={() => setConfirm(null)}>
                            Keep
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" onClick={() => setConfirm(item.id)}>
                          Delete…
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            );
          }}
        </Loaded>
      </div>
    </OverlayPanel>
  );
}
