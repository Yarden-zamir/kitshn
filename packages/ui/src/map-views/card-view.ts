// The views that cards bring (`access/card-view`): which there are for this person, and how the page of one talks to
// kitshn. The page gets the state of a view and may ask, as the Map and the List do (view-contract.ts).
import {
  APP_VIEW_SENDS,
  cardView,
  isRecord,
  machinePlace,
  readCardViewRequest,
  VIEW_CONTRACT,
  VIEW_SENDS,
  workloadDriver,
  type Card,
  type CardId,
  type Graph,
  type ViewAnswer,
  type ViewReads,
  type ViewState,
} from "@kitshn/core/client";
import { cardFace } from "../rooms/face.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";

export interface CardViewOf {
  readonly card: Card;
  readonly name: string;
  /** The page of the view, or null while its card has no address that a browser opens in a frame. */
  readonly url: string | null;
  readonly loads: readonly string[];
  readonly reads: ViewReads;
  /** What kitshn can say about what leaves the page. */
  readonly sends: string;
}
const NOTHING: ViewReads = { cards: [], rooms: [] };
export const readsNothing = ({ cards, rooms }: ViewReads) => cards.length === 0 && rooms.length === 0;

/** The view of this card for this person, or null for a card that brings none. */
export function viewOfCard(card: Card, snapshot: Pick<RoomsSnapshot, "views">): CardViewOf | null {
  const view = cardView(card);
  if (view === null) return null;
  const { address } = cardFace(card);
  const base = address === null ? null : addressUrl(address);
  // A browser loads no plain HTTP page inside kitshn, which is on HTTPS.
  const secure = base !== null && (base.startsWith("https:") || new URL(base).hostname === "localhost");
  return {
    card,
    name: view.name,
    url: secure ? new URL(view.path, base).href : null,
    loads: view.loads,
    reads: snapshot.views?.[card.id] ?? NOTHING,
    sends: workloadDriver(card) === "site" && machinePlace(card) === null ? VIEW_SENDS : APP_VIEW_SENDS,
  };
}
/** The views that this person added on this device, in the order in which they added them. */
export const addedViews = (graph: Graph, snapshot: RoomsSnapshot, added: readonly string[]): CardViewOf[] =>
  added.flatMap((id) => {
    const card = graph.cards.get(id as CardId);
    return (card && viewOfCard(card, snapshot)) ?? [];
  });

/** Whether `next` lacks something that `before` had, so what the page holds in its memory is too much now. */
export const lost = (before: ViewReads, next: ViewReads) =>
  before.cards.some((id) => !next.cards.includes(id)) || before.rooms.some((id) => !next.rooms.includes(id));

/** How the page of a view runs: its scripts and its own storage, and no window, form, dialog or download. */
export const VIEW_SANDBOX = "allow-scripts allow-same-origin";
/** The frame around the page. Only this address opens in it, so the page cannot carry a name away in the address of another. */
export const wrapperOf = (url: string) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src ${new URL(url).origin}"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}body{overflow:hidden}</style>`;

/** Without an answer of the page for this long, kitshn says so. */
export const ANSWER_MS = 8000;
/** More requests than this in a second come from no hand. */
const MOST = 8;

/** A browser counts a press for this long, and says of it only that there was one. */
const PRESS_MS = 5000;
/**
 * Whether the person just pressed something inside the view. The page itself cannot prove it, so kitshn never takes its
 * word. "maybe": there was a press, but also one of kitshn's own in the same seconds, or this browser does not say.
 */
export type Pressed = "yes" | "maybe" | "no";
export function watchPresses(page: Window, now: () => number = Date.now) {
  let own = Number.NEGATIVE_INFINITY;
  // A press inside the frame never reaches this page, so each one that does is of kitshn.
  const note = () => void (own = now());
  const kinds = ["pointerdown", "pointerup", "keydown"] as const;
  for (const kind of kinds) page.addEventListener(kind, note, true);
  return {
    inside: (): Pressed => {
      const { userActivation } = page.navigator;
      if (userActivation === undefined) return "maybe";
      if (!userActivation.isActive) return "no";
      return now() - own > PRESS_MS ? "yes" : "maybe";
    },
    stop: () => {
      for (const kind of kinds) page.removeEventListener(kind, note, true);
    },
  };
}

/** What kitshn says in its bar about a request of the page. `open`: an address that a press on this line opens. */
export interface ViewWord {
  readonly text: string;
  readonly open: string | null;
}
export interface Answering {
  readonly name: string;
  /** What the page got: `cutForView`. */
  readonly state: ViewState;
  readonly pressed: () => Pressed;
  /** The keys go to the frame of the view, as after a press in it. */
  readonly focused: () => boolean;
  readonly openCard: (cardId: CardId) => void;
  readonly openAddress: (url: string) => void;
  readonly say: (word: ViewWord | null) => void;
}
/**
 * Answers one request from the page of a card. kitshn decides here alone, and the page never learns why it got a no: the
 * person reads it. It never goes through the `ask` of the shared frame, which does everything that the List may.
 */
export function answerCardView(value: unknown, on: Answering): ViewAnswer {
  const { name, say } = on;
  const no = (text: string, open: string | null = null) => {
    say({ text, open });
    return "refused" as const;
  };
  const read = readCardViewRequest(value, on.state);
  if (read === "closed")
    return no(`${name} asked for something that a view of a card may not do. It only shows and opens cards.`);
  if (read === "unseen") return no(`${name} asked for a card that is gone, or that it may not see.`);
  const pressed = on.pressed();
  if (read.ask === "open-card") {
    if (pressed === "no" || (pressed === "maybe" && !on.focused()))
      return no(`${name} wanted to open a card without a press of yours.`);
    on.openCard(read.cardId);
  } else {
    const url = addressUrl(read.url);
    if (url === null || pressed === "no")
      return no(`${name} wanted to open an address without a press of yours.`);
    // The person decides where it is not sure, by a press on kitshn itself.
    if (pressed === "maybe") return no(`${name} wants to open ${new URL(url).host}.`, url);
    on.openAddress(url);
  }
  say(null);
  return "done";
}

/** The line between kitshn and the page of a view. */
export function connect(
  port: MessagePort,
  ask: (request: unknown) => Promise<ViewAnswer>,
  onAnswer: () => void,
  now: () => number = Date.now,
) {
  let times: number[] = [];
  let turn = 0;
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!isRecord(data)) return;
    if (data["got"] === turn) onAnswer();
    const { id, request } = data;
    if (typeof id !== "number") return;
    times = [...times.filter((at) => now() - at < 1000), now()];
    void (times.length <= MOST ? ask(request) : Promise.resolve<ViewAnswer>("refused")).then((answer) =>
      port.postMessage({ id, answer }),
    );
  };
  return {
    send: (state: ViewState) => port.postMessage({ state, turn: ++turn }),
    close: () => port.close(),
  };
}
export const HELLO = { kitshn: "view", contract: VIEW_CONTRACT } as const;
