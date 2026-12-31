// A view that a card brings: its page in a frame, below a bar of kitshn that always says who draws here and leads back. It
// gets the same `state` and `ask` as the Map, and all of it goes by message (card-view.ts). What a page in another
// website cannot do by itself happens here: files and Members that somebody drags over it, and the images of cards.
import { viewNames, type Graph, type ViewProps, type ViewSubject } from "@kitshn/core/client";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { isPausedView, pauseView, watchQuestions } from "../lib/page-questions.ts";
import type { ViewSays } from "../lib/state.ts";
import { Button } from "../primitives/Button.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { CardMark } from "../rooms/CardMark.tsx";
import { carriesDrop } from "../rooms/drop/take.ts";
import { cardFace } from "../rooms/face.ts";
import {
  ANSWER_MS,
  atWindow,
  connect,
  HELLO,
  VIEW_SANDBOX,
  wrapperOf,
  type CardViewOf,
  type LineEnds,
} from "./card-view.ts";
import { imagesOf, imageTurn, loadImage, watchImages, withImages } from "./view-images.ts";
import type { RoomView } from "./views.ts";
import "./card-view.css";

/** What the frame of a view knows besides the state of a view. */
export interface CardViewFacts {
  readonly of: CardViewOf;
  readonly member: RoomView["member"];
  readonly says: ViewSays | undefined;
  /** All that this person sees, for what the view does not read any more. */
  readonly graph: Graph;
  readonly onOpenCard: (cardId: CardViewOf["card"]["id"]) => void;
  /** Opens what the view may do. */
  readonly onAbout: () => void;
  /** Goes to the Map or the List. */
  readonly onLeave: () => void;
}
export const CardViewContext = createContext<CardViewFacts | null>(null);

/** Whether `next` lacks something that is still here for this person, so the page holds more in its memory than it may read. */
export function lost(before: ViewSays | undefined, next: ViewSays | undefined, graph: Graph): boolean {
  if (before === undefined) return false;
  const { reads } = before;
  const now = next?.reads;
  if (reads === "all" || now === "all") return reads === "all" && now !== "all";
  return (["rooms", "cards"] as const).some((kind) => {
    const has = new Set<string>(now?.[kind]);
    const there: ReadonlyMap<string, unknown> = graph[kind];
    return reads[kind].some((id) => !has.has(id) && there.has(id));
  });
}

/** Stands behind the contract like the Map and the List. */
export function CardView(props: ViewProps) {
  const facts = useContext(CardViewContext);
  return facts && <Framed key={facts.of.card.id} {...props} {...facts} />;
}

function Framed({
  of,
  member,
  says,
  graph,
  state,
  ask,
  onOpenCard,
  onAbout,
  onLeave,
}: ViewProps & CardViewFacts) {
  const { card, name, url } = of;
  // What the page read once stays in its memory, so it starts anew when it may read less.
  const [[known, life], setLife] = useState<readonly [ViewSays | undefined, number]>([says, 0]);
  if (known !== says) setLife([says, lost(known, says, graph) ? life + 1 : life]);
  const [again, setAgain] = useState(0);
  const paused = useSyncExternalStore(watchQuestions, () => isPausedView(member));
  const bar = useRef<HTMLElement>(null);
  const title = cardFace(card).title;
  return (
    <section className="card-view" aria-label={name}>
      <header ref={bar} className="card-view-bar">
        <CardMark card={card} />
        <p className="card-view-who">
          <button
            type="button"
            className="card-view-name"
            aria-label={`${name}, what it may do`}
            onClick={onAbout}
          >
            <strong className="clip" dir="auto">
              {name}
            </strong>
            <Icon name="down" />
          </button>
          {paused ? (
            <span className="clip" role="status">
              Paused. It changes and opens nothing.
            </span>
          ) : (
            <span className="clip">
              by{" "}
              <button type="button" onClick={() => onOpenCard(card.id)}>
                {title}
              </button>
            </span>
          )}
        </p>
        {paused ? (
          <Button size="sm" variant="primary" onClick={() => pauseView(member, false)}>
            Let it go on
          </Button>
        ) : (
          <Button size="sm" onClick={() => pauseView(member)}>
            Pause
          </Button>
        )}
        <Button size="sm" onClick={onLeave}>
          Leave
        </Button>
      </header>
      {url === null ? (
        <div className="card-view-note" role="status">
          <h2>{name} shows nothing</h2>
          <p>{title} has no address that opens here. A view needs a page on HTTPS.</p>
          <Button onClick={() => onOpenCard(card.id)}>Open {title}</Button>
        </div>
      ) : (
        <Page
          key={`${card.id} ${url} ${life} ${again}`}
          url={url}
          name={name}
          bar={bar}
          state={state}
          ask={ask}
          onAgain={() => setAgain(again + 1)}
        />
      )}
    </section>
  );
}

/** Without a move of the pointer for this long, a drag from outside is over: a browser says nothing when it leaves the window. */
const DRAG_MS = 700;

function Page({
  url,
  name,
  bar,
  state,
  ask,
  onAgain,
}: ViewProps & {
  readonly url: string;
  readonly name: string;
  readonly bar: RefObject<HTMLElement | null>;
  readonly onAgain: () => void;
}) {
  const wrapper = useRef<HTMLIFrameElement>(null);
  const line = useRef<ReturnType<typeof connect> | null>(null);
  const waits = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [silent, setSilent] = useState(false);
  const [dragged, setDragged] = useState(false);
  const [under, setUnder] = useState<ViewSubject | null>(null);
  const turn = useSyncExternalStore(watchImages, imageTurn);
  const shown = withImages(state, turn);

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
  const request = useEffectEvent<LineEnds["ask"]>(async (asked) => {
    const placed = atWindow(asked, wrapper.current!.getBoundingClientRect());
    if (!viewNames(asked).includes("screen.open")) return ask(placed);
    // What opens can lie where the next press lands, and only the page knows when that comes. So it is drawn before the
    // time starts: on a slow device the time was over before anybody saw the panel.
    const answering = flushSync(() => ask(placed));
    const end = restPresses(bar.current);
    const answer = await answering;
    end();
    // A menu or a list answers when somebody chose there, and what they chose can open the next thing.
    if (answer === "done") restPresses(bar.current);
    return answer;
  });
  const send = useEffectEvent(() => {
    if (line.current?.send(shown)) expect();
  });
  const open = useEffectEvent((page: HTMLIFrameElement) => {
    // Each page of the view that loads gets a line of its own, and the one before gets nothing any more.
    line.current?.close();
    const { port1, port2 } = new MessageChannel();
    line.current = connect(port1, {
      ask: request,
      onAnswer: answered,
      onDrag: () => setDragged(true),
      onUnder: setUnder,
    });
    // The places of the page before are not those of this one.
    void request({ ask: "show-previews", previews: [], screen: state.screen });
    page.contentWindow?.postMessage(HELLO, new URL(url).origin, [port2]);
    send();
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
  const images = imagesOf(state).join("\n");
  useEffect(() => {
    for (const address of images.split("\n").filter(Boolean)) loadImage(address);
  }, [images]);
  useEffect(send);

  // A file from outside belongs to the page under the pointer, and a page of another website would get it. So a sheet of
  // kitshn lies over the view while somebody drags, and the view only says what is under the pointer.
  const carries = state.dropMember !== null;
  useEffect(() => {
    const enter = (event: DragEvent) => {
      if (carriesDrop([...(event.dataTransfer?.types ?? [])])) setDragged(true);
    };
    document.addEventListener("dragenter", enter);
    return () => document.removeEventListener("dragenter", enter);
  }, []);
  const look = useEffectEvent((at: { readonly clientX: number; readonly clientY: number }) => {
    const box = wrapper.current!.getBoundingClientRect();
    line.current?.look({ x: at.clientX - box.left, y: at.clientY - box.top });
  });
  const over = carries || dragged;
  useEffect(() => {
    if (!over) return;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      setDragged(false);
      setUnder(null);
    };
    const move = (event: DragEvent | PointerEvent) => {
      look(event);
      if (event.type !== "dragover") return;
      clearTimeout(quiet);
      quiet = setTimeout(done, DRAG_MS);
    };
    // After the drop has read what lies there.
    const drop = () => void setTimeout(done);
    if (!carries) quiet = setTimeout(done, DRAG_MS);
    window.addEventListener("dragover", move, true);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("drop", drop, true);
    window.addEventListener("dragend", drop, true);
    return () => {
      clearTimeout(quiet);
      window.removeEventListener("dragover", move, true);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("drop", drop, true);
      window.removeEventListener("dragend", drop, true);
    };
  }, [over, carries]);
  const intoRoom =
    under === null
      ? undefined
      : "roomId" in under
        ? under.roomId
        : state.cards.find(({ id }) => id === under.cardId)?.roomId;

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
        </div>
      )}
      <div className="card-view-body">
        <iframe ref={wrapper} className="card-view-page" aria-label={name} srcDoc={wrapperOf(url)} />
        {over && (
          <div
            className="card-view-sheet"
            data-card={under !== null && "cardId" in under && intoRoom ? under.cardId : undefined}
            data-into={intoRoom}
          />
        )}
      </div>
    </>
  );
}

/** How long a press outside of the view rests after its page opened something. Two presses of one hand are closer together. */
const REST_MS = 600;
const PRESSES = ["pointerdown", "mousedown", "click", "keydown"] as const;
/**
 * Lets no press reach a panel or dialog that a page opened a moment ago: the page chose the moment and often the place, and
 * what somebody does there is their own act. What they choose in a menu counts for the view, so that needs no rest.
 */
function restPresses(bar: Element | null): () => void {
  const until = performance.now() + REST_MS;
  const stop = (event: Event) => {
    const { target } = event;
    // When somebody pressed, not when a busy page hears of it.
    if (event.timeStamp >= until) return end();
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    if (!(target instanceof Element) || bar?.contains(target) || target.closest("[role='menu']")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const end = () => {
    for (const kind of PRESSES) window.removeEventListener(kind, stop, true);
  };
  for (const kind of PRESSES) window.addEventListener(kind, stop, true);
  setTimeout(end, REST_MS);
  return end;
}
