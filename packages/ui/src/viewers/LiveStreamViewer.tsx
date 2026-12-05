// A reusable monospace stream viewer for logs, deploys and `exec.run`. The output streams live and is never
// stored (docs/v3/architecture.md section 4). Status shows as text and color: no spinner, no pulse.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { ActionGate, gateSentence } from "../rooms/ActionGate.tsx";
import { ALLOW, type Gate } from "../rooms/impact.ts";

/** The gate of a stream that the Worker refused until a passkey: no Wire is known, the refusal says why. */
const passkeyRefusal = (note: StreamNote | null): Gate => ({
  kind: "passkey",
  reason: note?.text ?? "This stream needs a passkey.",
});

export interface StreamLine {
  /** Epoch ms. */
  readonly at: number;
  readonly text: string;
  readonly tone: "plain" | "warn" | "error";
}
/** `passkey`: the op refused the call until the viewer confirms a passkey (K-1723). */
export type StreamEnd = "done" | "failed" | "asked" | "passkey";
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

/** `gated`: the stream waits for the viewer to start it through its gate. */
type StreamState = "gated" | "live" | StreamEnd;
const STATE: Record<StreamState, { readonly text: string; readonly tone: TagTone }> = {
  gated: { text: "NOT STARTED", tone: "stone" },
  live: { text: "LIVE", tone: "green" },
  passkey: { text: "NEEDS PASSKEY", tone: "accent" },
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
  /**
   * The gate of the stream op for the viewer (impact.ts). A passkey, an approval or a block waits for the viewer:
   * the stream starts from an `ActionGate` button, never on its own.
   */
  readonly gate?: Gate | undefined;
  /** The same stream through the passkey Access app. A passkey gate, or a passkey refusal, starts it. */
  readonly passkeySource?: StreamSource | null | undefined;
  /** The text of the start button: `Open live logs`. */
  readonly startLabel?: string | undefined;
}

type Run = "plain" | "passkey";

export function LiveStreamViewer({
  source,
  label,
  gate = ALLOW,
  passkeySource = null,
  startLabel = `Open ${label.toLowerCase()}`,
}: LiveStreamViewerProps) {
  const [lines, setLines] = useState<readonly StreamLine[]>([]);
  const gated = gate.kind !== "allow";
  const [state, setState] = useState<StreamState>(gated ? "gated" : "live");
  const [note, setNote] = useState<StreamNote | null>(null);
  /** Which source runs: none while a gate waits for the viewer. A new `source` resets it. */
  const [running, setRunning] = useState<{ readonly from: StreamSource; readonly run: Run | null }>({
    from: source,
    run: gated ? null : "plain",
  });
  if (running.from !== source) setRunning({ from: source, run: gated ? null : "plain" });
  const active = running.run === "passkey" ? passkeySource : running.run === "plain" ? source : null;
  /** Bumped by Restart, which starts the source again. */
  const [run, setRun] = useState(0);
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const searchId = useId();

  useEffect(() => {
    setLines([]);
    setNote(null);
    if (active === null) {
      setState("gated");
      return;
    }
    setState("live");
    return active(
      (line) => setLines((prev) => (prev.length >= MAX_LINES ? [...prev.slice(1), line] : [...prev, line])),
      (end, endNote) => {
        setState(end);
        setNote(endNote ?? null);
      },
    );
  }, [active, run]);

  useLayoutEffect(() => {
    const element = box.current;
    if (follow && element) element.scrollTop = element.scrollHeight;
  }, [lines, follow]);

  /** A passkey refusal at run time wins over an upfront gate that missed it. */
  const shownGate = state === "passkey" && gate.kind !== "passkey" ? passkeyRefusal(note) : gate;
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
        {state !== "live" && state !== "gated" && state !== "passkey" && (
          <Button size="sm" onClick={() => setRun((each) => each + 1)}>
            Restart
          </Button>
        )}
      </div>
      {(state === "gated" || state === "passkey") && (
        <div className="stream-gate">
          <ActionGate
            gate={shownGate}
            disabled={shownGate.kind === "passkey" && passkeySource === null}
            onRun={(passkey) => {
              setRunning({ from: source, run: passkey ? "passkey" : "plain" });
              setRun((each) => each + 1);
            }}
          >
            {startLabel}
          </ActionGate>
          <span className="muted">{gateSentence(shownGate)}</span>
        </div>
      )}
      {note !== null && state !== "passkey" && (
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
