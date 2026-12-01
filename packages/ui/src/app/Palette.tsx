// The `⌘K` / `Ctrl+K` command palette: one list of actions, Rooms, cards and Members, filtered by every word of the
// query. Arrow keys move, Enter runs, Escape closes.
import { useEffect, useId, useRef, useState } from "react";
import { Dialog } from "../primitives/Dialog.tsx";
import { Tag } from "../primitives/Tag.tsx";

export const PALETTE_GROUPS = ["Action", "Room", "Card", "Member"] as const;

export interface PaletteEntry {
  /** Unique across the list. */
  readonly id: string;
  readonly group: (typeof PALETTE_GROUPS)[number];
  readonly label: string;
  /** More words to match, such as a card kind or address. */
  readonly keywords?: string;
  readonly run: () => void;
}

const MAX_SHOWN = 50;
const STEP: Partial<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 };

/** The entries whose label, group or keywords hold every word of the query, at most `MAX_SHOWN`. */
export function matching(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const words = query.toLowerCase().split(" ").filter(Boolean);
  return entries
    .filter((entry) => {
      const text = `${entry.label} ${entry.group} ${entry.keywords ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .slice(0, MAX_SHOWN);
}

export interface PaletteProps {
  readonly entries: readonly PaletteEntry[];
  readonly onClose: () => void;
}

export function Palette({ entries, onClose }: PaletteProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const shown = matching(entries, query);
  const current = Math.min(active, shown.length - 1);

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    document.getElementById(`${listId}-${current}`)?.scrollIntoView?.({ block: "nearest" });
  }, [current, listId]);

  const run = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };

  return (
    <Dialog open onClose={onClose} heading="Command palette">
      <div className="palette">
        <input
          ref={input}
          className="field"
          role="combobox"
          aria-label="Find a Room, card, Member or action"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown[current] ? `${listId}-${current}` : undefined}
          placeholder="Find a Room, card, Member or action…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            const step = STEP[event.key];
            if (step !== undefined && shown.length > 0) {
              event.preventDefault();
              setActive((current + step + shown.length) % shown.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              run(shown[current]);
            }
          }}
        />
        <ul id={listId} role="listbox" aria-label="Results" className="palette-list">
          {shown.length === 0 && <li className="muted palette-none">Nothing matches.</li>}
          {shown.map((entry, index) => (
            <li
              key={entry.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === current}
              className="palette-option"
              onPointerMove={() => setActive(index)}
              onClick={() => run(entry)}
            >
              <span className="clip">{entry.label}</span>
              <Tag>{entry.group}</Tag>
            </li>
          ))}
        </ul>
        <p className="palette-hint muted">↑ ↓ to move · Enter to run · Esc to close</p>
      </div>
    </Dialog>
  );
}
