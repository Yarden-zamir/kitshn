// One async read of a panel: its state, a reload, and the view of the loading and failed states as text (no spinner).
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { useAskedRead, type Asked } from "../lib/asked-read.ts";
import { BACKGROUND, isLocked, onUnlock, PluginOpRefused, UNLOCK, type ReadCall } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";

export type Load<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  /** `locked`: the read needs a passkey, and only a person may start that (`unlock`). */
  | {
      readonly status: "failed";
      readonly message: string;
      readonly locked: boolean;
      /** It needs an approval, and only a person may ask for that (`ask`). */
      readonly asks?: boolean;
    };

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const LIVE_WINDOW_MS = 250;
/** The least time between two live reads. A build moves many Jobs, one after the other, and each read costs rows. */
export const LIVE_GAP_MS = 5_000;
const MAX_READ_WAIT_MS = 10_000;

/**
 * Filters and manual reloads take effect immediately. Group live events in a fixed window from the first
 * event, and wait longer after a live read that just ran. If a read takes longer, show its result and read once more so a busy stream cannot starve the view.
 */
export function usePanelRead(
  /** `live`: a live event started it, and nobody asked for it. */
  read: (current: () => boolean, live: boolean) => Promise<void>,
  key: string | object,
  liveTick: number,
) {
  const [version, setVersion] = useState(0);
  const run = useEffectEvent(read);
  const schedule = useRef<() => void>(() => {});
  const seen = useRef(liveTick);
  useEffect(() => {
    seen.current = liveTick;
    let generation = 0;
    const start = (live = false) => {
      const id = ++generation;
      return run(() => id === generation, live);
    };
    let loading = start();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastLive = -Infinity;
    schedule.current = () => {
      if (timer !== undefined) return;
      timer = setTimeout(
        () => {
          const id = generation;
          const next = () => {
            if (id !== generation) return;
            clearTimeout(timer);
            timer = undefined;
            lastLive = Date.now();
            loading = start(true);
          };
          // A stuck request must not block later updates. Ignore its reply once the next read starts.
          timer = setTimeout(next, MAX_READ_WAIT_MS);
          void loading.then(next);
        },
        Math.max(LIVE_WINDOW_MS, lastLive + LIVE_GAP_MS - Date.now()),
      );
    };
    return () => {
      generation += 1;
      clearTimeout(timer);
    };
  }, [key, version]);
  useEffect(() => {
    if (seen.current === liveTick) return;
    seen.current = liveTick;
    schedule.current();
  }, [liveTick]);
  return () => setVersion((each) => each + 1);
}

/**
 * Keep the old data on screen until a reload lands. The page starts each read, so `read` passes its `call` on to the op
 * and never prompts. `unlock` is for the click of a person: it reads through the passkey, and every other locked read of
 * the page then loads too. `partly`: null when the data is whole, else why some of it still needs a passkey.
 * `why`: why the last Unlock of a person failed, until a read gets everything.
 */
export function useLoad<T>(
  read: (call: ReadCall) => Promise<T>,
  key = "",
  liveTick = 0,
  partly: (data: T) => string | null = () => null,
) {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const [why, setWhy] = useState<string | null>(null);
  /** A person pressed Unlock, and the next read is theirs alone. */
  const asked = useRef(false);
  /** The read of a person runs, and its answer will show. */
  const unlocking = useRef(false);
  const reload = usePanelRead(
    async (current) => {
      const person = asked.current;
      asked.current = false;
      unlocking.current = person;
      let refusal: string | null;
      try {
        const data = await read(person ? UNLOCK : BACKGROUND);
        refusal = partly(data);
        if (current()) setState({ status: "ready", data });
      } catch (error) {
        refusal = messageOf(error);
        if (current())
          setState({
            status: "failed",
            message: refusal,
            locked: isLocked(error),
            asks: needsApproval(error),
          });
      }
      // The page may read again while the prompt waits: the person still learns how it ended.
      if (person || (current() && refusal === null)) setWhy(refusal);
      if (current()) unlocking.current = false;
    },
    key,
    liveTick,
  );
  const locked = state.status === "failed" && state.locked;
  const waits = locked || (state.status === "ready" && partly(state.data) !== null);
  useEffect(() => (waits ? onUnlock(() => unlocking.current || reload()) : undefined), [waits]);
  const unlock = () => {
    asked.current = true;
    reload();
  };
  const request = useAskedRead();
  return {
    state,
    reload,
    unlock,
    locked,
    why,
    asked: request.asked,
    asks: state.status === "failed" && state.asks === true,
    ask: () =>
      request.ask(
        read,
        (data) => setState({ status: "ready", data }),
        (error) => setWhy(messageOf(error)),
      ),
  };
}

const needsApproval = (error: unknown) => error instanceof PluginOpRefused && error.code === "approval";

/** What stands in for what an approval shows. `who`: the people who approve. */
export function NeedsApproval({
  what,
  who,
  asked,
  onAsk,
  why = null,
  disabled = false,
}: {
  readonly what: string;
  readonly who: string | undefined;
  readonly asked: Asked;
  readonly onAsk: () => void;
  readonly why?: string | null;
  readonly disabled?: boolean;
}) {
  const waits = asked.at === "waits";
  return (
    <div className="panel-note panel-locked" role={waits ? "status" : undefined}>
      <Tag tone={waits ? "info" : "warning"}>{waits ? "Waiting" : "Needs approval"}</Tag>
      <span className="grow">
        {waits
          ? asked.text
          : `${what.charAt(0).toUpperCase()}${what.slice(1)}. ${who ? `${who} ${/ and /.test(who) ? "approve" : "approves"}.` : ""}`}
      </span>
      {waits && (
        <a className="btn sm" href={asked.link} target="_blank" rel="noreferrer">
          See the request
        </a>
      )}
      {(!waits || asked.byHand) && (
        <Button size="sm" disabled={disabled || asked.at === "asking"} onClick={onAsk}>
          {waits ? "Show" : "Ask"}
        </Button>
      )}
      {waits && (
        <Button size="sm" onClick={asked.stop}>
          Stop waiting
        </Button>
      )}
      {!waits && why !== null && <p className="panel-locked-why">{why}</p>}
    </div>
  );
}

/** What stands in for data that needs a passkey. `why`: why the last Unlock failed. */
export function Locked({
  what,
  onUnlock,
  why,
}: {
  readonly what: string;
  readonly onUnlock: () => void;
  readonly why: string | null;
}) {
  return (
    <div className="panel-note panel-locked" role="status">
      <Tag tone="accent">Locked</Tag>
      <span>Confirm your passkey to see {what}.</span>
      <Button size="sm" onClick={onUnlock}>
        Unlock 🔑
      </Button>
      {why !== null && <p className="panel-locked-why">{why}</p>}
    </div>
  );
}

type Waits = Pick<ReturnType<typeof useLoad>, "asks" | "asked" | "ask" | "locked" | "unlock" | "why">;
interface BlockedProps {
  readonly load: Waits;
  /** For the text, such as `the keys of this card`. */
  readonly what: string;
  /** The people who approve, where the map knows them. */
  readonly who?: string | undefined;
}
/** The line with Ask, for a read that needs an approval. Nothing for any other. */
export const AskLine = ({ load, what, who }: BlockedProps) =>
  load.asks ? (
    <NeedsApproval what={what} who={who} asked={load.asked} onAsk={load.ask} why={load.why} />
  ) : null;
/** What stands in for a read that a person has to start: with an approval, or with their passkey. */
export const Blocked = (props: BlockedProps) =>
  props.load.locked ? (
    <Locked what={props.what} onUnlock={props.load.unlock} why={props.load.why} />
  ) : (
    <AskLine {...props} />
  );

/** The loading and failed text of a read, or `children` with its data. */
export function Loaded<T>({
  state,
  what,
  onRetry,
  onUnlock,
  why = null,
  load,
  children,
}: {
  readonly state: Load<T>;
  /** The read, where it can need an approval. */
  readonly load?: Waits;
  /** For the text, such as `the History`. */
  readonly what: string;
  readonly onRetry: () => void;
  /** `unlock` of a read that can need a passkey. */
  readonly onUnlock?: () => void;
  readonly why?: string | null;
  readonly children: (data: T) => ReactNode;
}) {
  if (state.status === "loading") return <p className="label">Loading {what}…</p>;
  if (load?.asks) return <AskLine load={load} what={what} />;
  if (state.status === "failed" && state.locked && onUnlock)
    return <Locked what={what} onUnlock={onUnlock} why={why} />;
  if (state.status === "failed")
    return (
      <div className="panel-note" role="alert">
        <p>
          Could not load {what}: {state.message}
        </p>
        <Button size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  return children(state.data);
}

/** A short local time, such as `Dec 1, 14:05`. */
export const when = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
