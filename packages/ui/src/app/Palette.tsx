// The `⌘K` / `Ctrl+K` command palette: one list of actions, panels, Rooms, cards and Members, filtered by every word of
// the query and shown under a heading per group. Arrow keys move, Enter selects, Escape closes.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";

/** The groups in the order the palette shows them. */
export const PALETTE_GROUPS = ["Action", "View", "Panel", "Room", "Card", "Use", "Member"] as const;
export type PaletteGroup = (typeof PALETTE_GROUPS)[number];

const GROUP_HEADING: Record<PaletteGroup, string> = {
  Action: "Manage",
  Use: "Use · Actions",
  View: "Views",
  Panel: "Panels",
  Room: "Rooms",
  Card: "Open · Cards",
  Member: "Members",
};

export interface PaletteEntry {
  /** Unique across the list. */
  readonly id: string;
  readonly group: PaletteGroup;
  readonly label: string;
  /** The icon before the label: a glyph, a Room swatch or a Member icon. */
  readonly icon: ReactNode;
  /** A short muted note after the label, such as the card kind. */
  readonly hint?: string;
  /** Context and exact identifiers must fit even when two labels are the same. */
  readonly detail?: string;
  /** More words to match, such as a card kind or address. */
  readonly keywords?: string;
  readonly run: () => void;
}

const PAGE_SIZE = 50;
const STEP: Partial<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 };

/**
 * How well an entry matches: 0 when its label is the query or ends with it (`machines` → `Open Machines`), 1 when its
 * label holds every word, 2 when only its group, hint or keywords do.
 */
function rank(entry: PaletteEntry, query: string, words: readonly string[]): 0 | 1 | 2 {
  const label = entry.label.toLowerCase();
  if (query !== "" && (label === query || label.endsWith(` ${query}`))) return 0;
  return words.every((word) => label.includes(word)) ? 1 : 2;
}

/**
 * The entries whose label, group, hint or keywords hold every word of the query. Each group stays
 * together: the group of the best match comes first, and in a group the better matches come first, so a name match
 * beats a keyword match.
 */
export function matching(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const words = query.toLowerCase().split(" ").filter(Boolean);
  const text = words.join(" ");
  const ranked = entries
    .filter((entry) => {
      const haystack =
        `${entry.label} ${GROUP_HEADING[entry.group]} ${entry.detail ?? ""} ${entry.hint ?? ""} ${entry.keywords ?? ""}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .map((entry) => ({ entry, rank: rank(entry, text, words) }));
  const best = new Map<PaletteGroup, number>();
  for (const { entry, rank } of ranked) best.set(entry.group, Math.min(best.get(entry.group) ?? 2, rank));
  const groupOrder = (group: PaletteGroup) =>
    (best.get(group) ?? 2) * PALETTE_GROUPS.length + PALETTE_GROUPS.indexOf(group);
  return ranked
    .toSorted((a, b) => groupOrder(a.entry.group) - groupOrder(b.entry.group) || a.rank - b.rank)
    .map(({ entry }) => entry);
}

export interface PaletteProps {
  readonly entries: readonly PaletteEntry[] | null;
  readonly onClose: () => void;
  readonly onImport?: (text: string) => string | null;
}

export function Palette({ entries, onClose, onImport }: PaletteProps) {
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const command = (text: string) => onImport && /\bkitshn\s+do\b|^\s*kitshn\s+--/.test(text);
  const review = (text: string) => {
    if (!onImport) return;
    const problem = onImport(text);
    if (!problem) onClose();
    else {
      setQuery("");
      setError(problem);
    }
  };
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const matches = error || command(query) ? [] : matching(entries ?? [], query);
  const shown = matches.slice(0, limit);
  const current = Math.min(active, shown.length - 1);
  // The groups in the order of `shown`, so the arrow keys move down the list as it reads.
  const groups = [...new Set(shown.map((entry) => entry.group))].map((group) => ({
    group,
    items: shown.flatMap((entry, index) => (entry.group === group ? [{ entry, index }] : [])),
  }));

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
    <Dialog open onClose={onClose} heading="Command palette" className="palette-dialog">
      <div className="palette">
        <input
          ref={input}
          className="field"
          role="combobox"
          aria-label="Find a Room, card, Member or action"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown[current] ? `${listId}-${current}` : undefined}
          placeholder="Search or paste a kitshn do command…"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onPaste={(event) => {
            // A single-line input would silently strip newlines from the pasted command.
            const text = event.clipboardData.getData("text/plain");
            if (!command(text)) return;
            event.preventDefault();
            review(text);
          }}
          value={query}
          onChange={(event) => {
            setError(null);
            setQuery(event.target.value);
            setActive(0);
            setLimit(PAGE_SIZE);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            const step = STEP[event.key];
            if (step !== undefined && shown.length > 0) {
              event.preventDefault();
              setActive((current + step + shown.length) % shown.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (event.repeat) return;
              if (command(query)) review(query);
              else run(shown[current]);
            }
          }}
        />
        <ul id={listId} role="listbox" aria-label="Results" className="palette-list">
          {shown.length === 0 && (
            <li role="presentation" className="muted palette-none">
              {error ? (
                <span role="alert">{error}</span>
              ) : command(query) ? (
                "Press Enter to review locally."
              ) : entries ? (
                "Nothing matches."
              ) : (
                "Map data is unavailable."
              )}
            </li>
          )}
          {groups.map(({ group, items }) => (
            <li key={group} role="group" aria-label={GROUP_HEADING[group]} className="palette-group">
              <span className="palette-heading" aria-hidden="true">
                {GROUP_HEADING[group]}
              </span>
              <ul role="presentation" className="palette-items">
                {items.map(({ entry, index }) => (
                  <li
                    key={entry.id}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={index === current}
                    className="palette-option"
                    onPointerMove={() => setActive(index)}
                    onClick={() => run(entry)}
                  >
                    <span className="palette-icon" aria-hidden="true">
                      {entry.icon}
                    </span>
                    {entry.detail ? (
                      <span className="palette-target">
                        <bdi>{entry.label}</bdi>
                        <span>{entry.detail}</span>
                        <span className="palette-hint-text">{entry.hint}</span>
                      </span>
                    ) : (
                      <>
                        <span className="clip">{entry.label}</span>
                        {entry.hint !== undefined && (
                          <span className="palette-hint-text clip">{entry.hint}</span>
                        )}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {matches.length > shown.length && (
          <Button
            size="sm"
            onClick={() => {
              setActive(shown.length);
              setLimit(limit + PAGE_SIZE);
              input.current?.focus();
            }}
          >
            Show more results
          </Button>
        )}
        <p className="palette-hint muted">↑ ↓ to move · Enter to select · Esc to close</p>
      </div>
    </Dialog>
  );
}
