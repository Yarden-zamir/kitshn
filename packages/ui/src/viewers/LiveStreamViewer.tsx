// A reusable monospace stream viewer for logs, deploys and `exec.run`. The output streams live and is never
// stored (docs/v3/architecture.md section 4). Status shows as text and color: no spinner, no pulse.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";

export interface StreamLine {
  /** Epoch ms. */
  readonly at: number;
  readonly text: string;
  readonly tone: "plain" | "warn" | "error";
}
export type StreamEnd = "done" | "failed" | "asked";
/** Why a stream ended, for people. `askId`: the Ask that the stream waits on, which `/ask/<askId>` answers. */
export interface StreamNote {
  readonly text: string;
  readonly askId: string | null;
}
/** Starts a stream: `onLine` per line, then `onEnd` once. Returns the stop. */
export type StreamSource = (
  onLine: (line: StreamLine) => void,
  onEnd: (end: StreamEnd, note?: StreamNote) => void,
) => () => void;

type StreamState = "live" | StreamEnd;
const STATE: Record<StreamState, { readonly text: string; readonly tone: TagTone }> = {
  live: { text: "LIVE", tone: "green" },
  done: { text: "DONE", tone: "stone" },
  failed: { text: "FAILED", tone: "coral" },
  asked: { text: "WAITS FOR ASK", tone: "warning" },
};

/** Lines kept in memory. Limit: older lines drop out; revisit if a stream needs a full scrollback. */
export const MAX_LINES = 5000;
/** How close to the bottom (px) still counts as "at the bottom" for Follow. */
const BOTTOM_SLACK = 24;

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false });

function marked(text: string, needle: string): ReactNode {
  if (needle === "") return text;
  const parts: ReactNode[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    parts.push(text.slice(from, at), <mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return parts;
}

export interface LiveStreamViewerProps {
  /** A new source clears the old lines and starts again. Keep it stable across renders (`useMemo`). */
  readonly source: StreamSource;
  readonly label: string;
}

export function LiveStreamViewer({ source, label }: LiveStreamViewerProps) {
  const [lines, setLines] = useState<readonly StreamLine[]>([]);
  const [state, setState] = useState<StreamState>("live");
  const [note, setNote] = useState<StreamNote | null>(null);
  /** Bumped by Restart, which starts the source again. */
  const [run, setRun] = useState(0);
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const searchId = useId();

  useEffect(() => {
    setLines([]);
    setState("live");
    setNote(null);
    return source(
      (line) => setLines((prev) => (prev.length >= MAX_LINES ? [...prev.slice(1), line] : [...prev, line])),
      (end, endNote) => {
        setState(end);
        setNote(endNote ?? null);
      },
    );
  }, [source, run]);

  useLayoutEffect(() => {
    const element = box.current;
    if (follow && element) element.scrollTop = element.scrollHeight;
  }, [lines, follow]);

  const needle = query.trim().toLowerCase();
  const shown = needle === "" ? lines : lines.filter((line) => line.text.toLowerCase().includes(needle));

  return (
    <section className="stream" aria-label={label}>
      <div className="stream-bar">
        <Tag tone={STATE[state].tone}>{STATE[state].text}</Tag>
        <label htmlFor={searchId} className="sr-only">
          Search {label}
        </label>
        <input
          id={searchId}
          className="field stream-search"
          type="search"
          placeholder="Search…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Switch label="Follow" checked={follow} onChange={(event) => setFollow(event.target.checked)} />
        <span className="stream-count mono">
          {needle === "" ? lines.length : `${shown.length} of ${lines.length}`} lines
        </span>
        {state !== "live" && (
          <Button size="sm" onClick={() => setRun((each) => each + 1)}>
            Restart
          </Button>
        )}
      </div>
      {note !== null && (
        <p className="stream-note" role="status">
          <span>{note.text}</span>
          {note.askId !== null && (
            <a href={`/ask/${encodeURIComponent(note.askId)}`} target="_blank" rel="noreferrer">
              Open the Ask ↗
            </a>
          )}
        </p>
      )}
      <div
        ref={box}
        className="stream-lines mono"
        role="log"
        tabIndex={0}
        onScroll={(event) => {
          const element = event.currentTarget;
          const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK;
          if (follow !== atBottom) setFollow(atBottom);
        }}
      >
        {shown.length === 0 ? (
          <div className="stream-empty">
            {lines.length === 0 ? "Waiting for output." : "No line matches."}
          </div>
        ) : (
          shown.map((line, index) => (
            <div
              key={`${line.at}-${index}`}
              className={cx("stream-line", line.tone !== "plain" && line.tone)}
            >
              <span className="stream-at">{clock(line.at)}</span>
              <span>{marked(line.text, needle)}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
