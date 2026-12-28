// A view that a card brings: its page in a frame, below a bar of kitshn that always says who draws here and leads back.
import {
  cutForView,
  readViewRequest,
  type CardId,
  type ViewProps,
  type ViewReads,
  type ViewState,
} from "@kitshn/core/client";
import { createContext, useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CardMark } from "../rooms/CardMark.tsx";
import { cardFace } from "../rooms/face.ts";
import {
  ANSWER_MS,
  connect,
  HELLO,
  lost,
  readsNothing,
  VIEW_SANDBOX,
  wrapperOf,
  type CardViewOf,
} from "./card-view.ts";
import "./card-view.css";

export interface CardViewProps extends ViewProps {
  readonly of: CardViewOf;
  readonly onOpenCard: (cardId: CardId) => void;
  /** Goes to the Map or the List. */
  readonly onLeave: () => void;
}

/** What the frame of a view knows besides the state of a view. */
export const CardViewContext = createContext<Pick<CardViewProps, "of" | "onOpenCard" | "onLeave"> | null>(
  null,
);
/** Stands behind the contract like the Map and the List. */
export function ShownCardView(props: ViewProps) {
  const more = useContext(CardViewContext);
  return more && <CardView key={more.of.card.id} {...props} {...more} />;
}

export function CardView({ of, state, ask, onOpenCard, onLeave }: CardViewProps) {
  const { card, name, url, reads } = of;
  // What the page read once stays in its memory, so it starts anew when it may read less.
  const [[known, life], setLife] = useState<readonly [ViewReads, number]>([reads, 0]);
  if (known !== reads) setLife([reads, lost(known, reads) ? life + 1 : life]);
  const [again, setAgain] = useState(0);
  const title = cardFace(card).title;
  const why =
    url === null
      ? `${title} has no address that opens here. A view needs a page on HTTPS.`
      : readsNothing(reads)
        ? "It may read nothing here: nobody shares anything with it that you see too. Whoever controls a Room can share it with this view."
        : null;
  return (
    <section className="card-view" aria-label={name}>
      <header className="card-view-bar">
        <CardMark card={card} />
        <p className="card-view-who">
          <strong className="clip">{name}</strong>
          <span className="clip">
            A view by the card{" "}
            <button type="button" onClick={() => onOpenCard(card.id)}>
              {title}
            </button>
          </span>
        </p>
        <Button size="sm" onClick={onLeave}>
          Leave
        </Button>
      </header>
      {url === null || why !== null ? (
        <div className="card-view-note" role="status">
          <h2>{name} shows nothing</h2>
          <p>{why}</p>
          <Button onClick={() => onOpenCard(card.id)}>Open {title}</Button>
        </div>
      ) : (
        <Page
          key={`${card.id} ${url} ${life} ${again}`}
          url={url}
          name={name}
          state={cutForView(state, reads)}
          ask={ask}
          onAgain={() => setAgain(again + 1)}
          onLeave={onLeave}
        />
      )}
    </section>
  );
}

function Page({
  url,
  name,
  state,
  ask,
  onAgain,
  onLeave,
}: ViewProps & {
  readonly url: string;
  readonly name: string;
  readonly onAgain: () => void;
  readonly onLeave: () => void;
}) {
  const wrapper = useRef<HTMLIFrameElement>(null);
  const line = useRef<ReturnType<typeof connect> | null>(null);
  const waits = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [silent, setSilent] = useState(false);
  const text = JSON.stringify(state);

  const answered = () => {
    clearTimeout(waits.current);
    waits.current = undefined;
    setSilent(false);
  };
  const expect = () => {
    waits.current ??= setTimeout(() => {
      waits.current = undefined;
      setSilent(true);
    }, ANSWER_MS);
  };
  const request = useEffectEvent(async (value: unknown) => {
    const read = readViewRequest(value, state);
    if (typeof read === "string") return read;
    if (read.ask === "menu") {
      const box = wrapper.current!.getBoundingClientRect();
      const clamp = (at: number, size: number) => Math.min(Math.max(at, 0), size);
      const at = { x: box.left + clamp(read.at.x, box.width), y: box.top + clamp(read.at.y, box.height) };
      return ask({ ...read, at });
    }
    return ask(read);
  });
  const send = useEffectEvent((next: ViewState) => {
    if (line.current === null) return;
    expect();
    line.current.send(next);
  });
  const open = useEffectEvent((page: HTMLIFrameElement) => {
    // Each page of the view that loads gets a line of its own, and the one before gets nothing any more.
    line.current?.close();
    const { port1, port2 } = new MessageChannel();
    line.current = connect(port1, request, answered);
    page.contentWindow?.postMessage(HELLO, new URL(url).origin, [port2]);
    send(state);
  });

  useEffect(() => {
    const frame = wrapper.current!;
    let page: HTMLIFrameElement | null = null;
    // The rule of the frame counts for a page that comes after it, so nothing loads before the frame did.
    const start = () => {
      const inside = frame.contentDocument;
      if (page !== null || !inside?.querySelector("meta")) return;
      page = inside.createElement("iframe");
      page.setAttribute("sandbox", VIEW_SANDBOX);
      page.setAttribute("allow", "");
      page.setAttribute("aria-label", name);
      page.referrerPolicy = "no-referrer";
      page.src = url;
      page.addEventListener("load", () => open(page!));
      expect();
      inside.body.append(page);
    };
    start();
    frame.addEventListener("load", start);
    return () => {
      frame.removeEventListener("load", start);
      clearTimeout(waits.current);
      waits.current = undefined;
      line.current?.close();
      line.current = null;
      page?.remove();
    };
    // `Page` has a key, so its address never changes.
  }, []);
  useEffect(() => send(JSON.parse(text) as ViewState), [text]);

  return (
    <>
      {silent && (
        <div className="card-view-silent" role="status">
          <p>
            <strong>{name} does not answer.</strong> If its page is private, open it once in a tab to sign in.
          </p>
          <Button size="sm" onClick={() => window.open(url, "_blank", "noopener")}>
            Open in a tab
          </Button>
          <Button size="sm" onClick={onAgain}>
            Try again
          </Button>
          <Button size="sm" onClick={onLeave}>
            Leave
          </Button>
        </div>
      )}
      <iframe ref={wrapper} className="card-view-page" aria-label={name} srcDoc={wrapperOf(url)} />
    </>
  );
}
