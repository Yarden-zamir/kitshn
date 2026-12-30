// The viewer of a stream: the live logs of a card and the output of a Job, over a Session (docs/v3/architecture.md
// section 3). stdout and stderr keep their order and show apart, by a channel mark and a filter. The end shows as
// text: the exit code of the Job, or why its Session closed. No spinner, no pulse.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type ReactNode,
} from "react";
import { useHold } from "../lib/reload.ts";
import {
  endWhenHidden,
  type StreamChannel,
  type StreamEnd,
  type StreamLine,
  type StreamSource,
} from "../lib/stream.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag, type TagTone } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { ActionGate, gateSentence } from "../rooms/ActionGate.tsx";
import { ALLOW, type Gate } from "../rooms/impact.ts";

/** `gated`: the stream waits for the viewer to start it through its gate. */
type ViewState =
  { readonly kind: "gated" | "connecting" | "live" } | { readonly kind: "ended"; readonly end: StreamEnd };

/** The tag of the state: what runs, or how it ended, with the exit code of a Job. */
export function stateTag(state: ViewState): { readonly text: string; readonly tone: TagTone } {
  switch (state.kind) {
    case "gated":
      return { text: "NOT STARTED", tone: "stone" };
    case "connecting":
      return { text: "CONNECTING", tone: "stone" };
    case "live":
      return { text: "LIVE", tone: "green" };
    case "ended":
      return endTag(state.end);
  }
}

function endTag(end: StreamEnd): { readonly text: string; readonly tone: TagTone } {
  switch (end.kind) {
    case "exit":
      if (end.error !== null) return { text: "DID NOT START", tone: "coral" };
      if (end.code === null) return { text: `SIGNAL ${end.signal ?? "?"}`, tone: "coral" };
      return { text: `EXIT ${end.code}`, tone: end.code === 0 ? "green" : "coral" };
    case "closed":
      return end.why === "ended" ? { text: "ENDED", tone: "stone" } : { text: "CLOSED", tone: "coral" };
    case "done":
      return { text: "DONE", tone: "stone" };
    case "failed":
      return { text: "FAILED", tone: "coral" };
    case "asked":
      return { text: "WAITS FOR ASK", tone: "warning" };
    case "passkey":
      return { text: "NEEDS PASSKEY", tone: "accent" };
    case "asks":
      return { text: "NEEDS APPROVAL", tone: "warning" };
  }
}

/** The sentence under the bar of an ended stream, or null when the tag says it all. */
function endNote(end: StreamEnd): string | null {
  if (end.kind !== "exit") return end.text;
  if (end.error !== null) return `The command did not start: ${end.error}`;
  return end.code === null ? `A signal (${end.signal ?? "unknown"}) ended the command.` : null;
}

/** The gate of a stream that the Worker refused until a passkey: no Wire is known, the refusal says why. */
const passkeyRefusal = (text: string): Gate => ({ kind: "passkey", reason: text });

type Filter = "all" | "stdout" | "stderr";
const FILTERS: readonly SegmentedOption<Filter>[] = [
  { value: "all", label: "All" },
  { value: "stdout", label: "Out", ariaLabel: "stdout" },
  { value: "stderr", label: "Err", ariaLabel: "stderr" },
];
const MARK: Record<StreamChannel, string> = { stdout: "out", stderr: "err", note: "kitshn" };

/** Lines kept in memory. Limit: older lines drop out; revisit if a stream needs a full scrollback. */
export const MAX_LINES = 5000;
/** How close to the bottom (px) still counts as "at the bottom" for Follow. */
const BOTTOM_SLACK = 24;

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false });

/** A copy of several lines holds only what the program wrote, one line for each, so it fits into a chat or a terminal. */
function copyLines(event: ClipboardEvent) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return;
  const lines = selection.getRangeAt(0).cloneContents().querySelectorAll(".stream-line:not(.note)");
  if (lines.length === 0) return;
  const text = [...lines].map((line) => line.querySelector(".stream-text")?.textContent ?? "");
  event.clipboardData.setData("text/plain", text.join("\n"));
  event.preventDefault();
}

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

export interface SessionViewerProps {
  /** A new source clears the old lines and starts again. Keep it stable across renders. */
  readonly source: StreamSource;
  readonly label: string;
  /**
   * The gate of the op for the viewer (impact.ts). A passkey, an approval or a block waits for the viewer: the stream
   * starts from an `ActionGate` button, never on its own.
   */
  readonly gate?: Gate | undefined;
  /** The same stream through the passkey Access app. A passkey gate, or a passkey refusal, starts it. */
  readonly passkeySource?: StreamSource | null | undefined;
  /** The text of the start button: `Open live logs`. */
  readonly startLabel?: string | undefined;
  /** The same stream with the Why of its Ask, when the gate predicts one; else an Ask gate starts `source`. */
  readonly askSource?: ((intent: string) => StreamSource) | null | undefined;
  /** The button after the Job exits; null shows none, as the output of an ended Job does not change. */
  readonly againLabel?: string | null;
}

export function SessionViewer({
  source,
  label,
  gate = ALLOW,
  passkeySource = null,
  startLabel = `Open ${label.toLowerCase()}`,
  askSource = null,
  againLabel = "Restart",
}: SessionViewerProps) {
  const [lines, setLines] = useState<readonly StreamLine[]>([]);
  const gated = gate.kind !== "allow";
  const [state, setState] = useState<ViewState>({ kind: gated ? "gated" : "connecting" });
  /** Which stream runs: none while a gate waits for the viewer. A new `source` resets it. */
  const [running, setRunning] = useState<{
    readonly from: StreamSource;
    readonly stream: StreamSource | null;
  }>({
    from: source,
    stream: gated ? null : source,
  });
  if (running.from !== source) setRunning({ from: source, stream: gated ? null : source });
  const active = running.stream;
  // Somebody may read along without a touch. A hidden tab ends the stream, which lets the page go.
  useHold(state.kind === "connecting" || state.kind === "live");
  /** Bumped by Restart and Reconnect, which start the source again. */
  const [run, setRun] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const searchId = useId();

  useEffect(() => {
    setLines([]);
    if (active === null) {
      setState({ kind: "gated" });
      return;
    }
    setState({ kind: "connecting" });
    return endWhenHidden(active)({
      onLive: () => setState({ kind: "live" }),
      onLine: (line) => {
        setState((current) => (current.kind === "connecting" ? { kind: "live" } : current));
        setLines((prev) => (prev.length >= MAX_LINES ? [...prev.slice(1), line] : [...prev, line]));
      },
      onEnd: (end) => setState({ kind: "ended", end }),
    });
  }, [active, run]);

  useLayoutEffect(() => {
    const element = box.current;
    if (follow && element) element.scrollTop = element.scrollHeight;
  }, [lines, follow]);

  const end = state.kind === "ended" ? state.end : null;
  /** A passkey refusal at run time wins over an upfront gate that missed it. */
  const needsPasskey = end?.kind === "passkey";
  // The map of this viewer can lack the share that asks, so the gate did not know.
  const needsAsk = end?.kind === "asks";
  const blocks = needsPasskey || needsAsk;
  const shownGate: Gate =
    needsPasskey && gate.kind !== "passkey"
      ? passkeyRefusal(end.text)
      : needsAsk && gate.kind !== "ask"
        ? { kind: "ask", reason: end.text }
        : gate;
  const needle = query.trim().toLowerCase();
  const shown = lines.filter(
    (line) =>
      (filter === "all" || line.channel === filter) &&
      (needle === "" || line.text.toLowerCase().includes(needle)),
  );
  /** What the program wrote, without the notes of kitshn. */
  const written = shown.flatMap((line) => (line.channel === "note" ? [] : [line.text]));
  /** Older lines can be gone once the memory is full. */
  const copies =
    shown.length !== lines.length ? "these" : lines.length < MAX_LINES ? "all" : `last ${MAX_LINES}`;
  const errors = lines.filter((line) => line.channel === "stderr").length;
  const tag = stateTag(state);
  const again =
    end === null || blocks
      ? null
      : end.kind === "closed"
        ? "Reconnect"
        : end.kind === "exit"
          ? againLabel
          : "Restart";
  const note = end === null || blocks ? null : endNote(end);

  return (
    <section className="stream" aria-label={label}>
      <div className="stream-bar">
        <Tag tone={tag.tone}>{tag.text}</Tag>
        <Segmented label={`Channels of ${label}`} options={FILTERS} value={filter} onChange={setFilter} />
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
          {shown.length === lines.length ? lines.length : `${shown.length} of ${lines.length}`} lines
          {errors > 0 && ` · ${errors} err`}
        </span>
        {written.length > 0 && (
          <CopyButton
            text={written.join("\n")}
            label={`Copy ${copies} lines of ${label}`}
            idle={`Copy ${copies}`}
          />
        )}
        {again !== null && (
          <Button size="sm" onClick={() => setRun((each) => each + 1)}>
            {again}
          </Button>
        )}
      </div>
      {(state.kind === "gated" || blocks) && (
        <div className="stream-gate">
          <ActionGate
            gate={shownGate}
            disabled={shownGate.kind === "passkey" && passkeySource === null}
            onRun={(passkey, intent) => {
              const stream = passkey
                ? passkeySource
                : intent !== undefined && askSource !== null
                  ? askSource(intent)
                  : source;
              setRunning({ from: source, stream });
              setRun((each) => each + 1);
            }}
          >
            {startLabel}
          </ActionGate>
          <span className="muted">{gateSentence(shownGate)}</span>
        </div>
      )}
      {note !== null && (
        <p className="stream-note" role="status">
          <span>{note}</span>
          {end?.kind === "asked" && (
            <a href={`/ask/${encodeURIComponent(end.askId)}`} target="_blank" rel="noreferrer">
              Open the request ↗
            </a>
          )}
        </p>
      )}
      <div
        ref={box}
        className="stream-lines mono"
        role="log"
        tabIndex={0}
        onCopy={copyLines}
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
            <div key={`${line.at}-${index}`} className={cx("stream-line", line.channel)}>
              {line.at !== null && <span className="stream-at">{clock(line.at)}</span>}
              <span className="stream-mark">{MARK[line.channel]}</span>
              <span className="stream-text">{marked(line.text, needle)}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
