// The views that cards bring (`access/card-view`): which there are for this person, and how the page of one talks to
// kitshn. The page gets the state of a view and may ask, as the Map and the List do (view-contract.ts).
import {
  APP_VIEW_SENDS,
  cardView,
  isRecord,
  machinePlace,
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
/** What opens something of kitshn, so it needs a click of the person in the last seconds. */
const NEEDS_CLICK: readonly string[] = ["open-card", "main", "choose-room", "menu", "new"];

/** The line between kitshn and the page of a view. `ask` reads the request, and the page never learns why it got a no. */
export function connect(
  port: MessagePort,
  ask: (request: unknown) => Promise<ViewAnswer>,
  onAnswer: () => void,
  now: () => number = Date.now,
  clicked: () => boolean = () => navigator.userActivation?.isActive ?? true,
) {
  let times: number[] = [];
  let turn = 0;
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!isRecord(data)) return;
    if (data["got"] === turn) onAnswer();
    const { id, request } = data;
    if (typeof id !== "number") return;
    times = [...times.filter((at) => now() - at < 1000), now()];
    const wants = isRecord(request) ? request["ask"] : null;
    const may =
      times.length <= MOST && (typeof wants !== "string" || !NEEDS_CLICK.includes(wants) || clicked());
    void (may ? ask(request) : Promise.resolve<ViewAnswer>("refused")).then((answer) =>
      port.postMessage({ id, answer }),
    );
  };
  return {
    send: (state: ViewState) => port.postMessage({ state, turn: ++turn }),
    close: () => port.close(),
  };
}
export const HELLO = { kitshn: "view", contract: VIEW_CONTRACT } as const;
