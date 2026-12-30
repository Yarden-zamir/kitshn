// The line between kitshn and the page of a view that a card brings (`access/card-view`). The page is a website of its own,
// so everything goes by message: the state one way, and its requests the other. A request that can be read goes into the
// `ask` of the frame, exactly like one of the Map.
import {
  APP_VIEW_SENDS,
  cardView,
  isRecord,
  machinePlace,
  readViewRequest,
  VIEW_CONTRACT,
  VIEW_SENDS,
  workloadDriver,
  type Card,
  type CardView,
  type ViewAnswer,
  type ViewProps,
  type ViewRequest,
  type ViewSpot,
  type ViewState,
  type ViewSubject,
} from "@kitshn/core/client";
import { cardFace } from "../rooms/face.ts";
import { addressUrl } from "../viewers/AddressPill.tsx";

export interface CardViewOf extends CardView {
  readonly card: Card;
  /** The page of the view, or null while its card has no address that a browser opens in a frame. */
  readonly url: string | null;
  /** What kitshn can say about what leaves the page. */
  readonly sends: string;
}
/** The view that this card brings, or null. */
export function cardViewOf(card: Card): CardViewOf | null {
  const view = cardView(card);
  if (view === null) return null;
  const { address } = cardFace(card);
  const base = address === null ? null : addressUrl(address);
  // A browser loads no plain HTTP page inside kitshn, which is on HTTPS.
  const secure = base !== null && (base.startsWith("https:") || new URL(base).hostname === "localhost");
  return {
    ...view,
    card,
    url: secure ? new URL(view.path, base).href : null,
    sends: workloadDriver(card) === "site" && machinePlace(card) === null ? VIEW_SENDS : APP_VIEW_SENDS,
  };
}

/** How the page of a view runs: its scripts and its own storage, and no window, form, dialog or download. */
export const VIEW_SANDBOX = "allow-scripts allow-same-origin";
/** The frame around the page. Only this address opens in it, so the page cannot carry a name away in the address of another. */
export const wrapperOf = (url: string) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src ${new URL(url).origin}"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}body{overflow:hidden}</style>`;

/** Without an answer of the page for this long, kitshn says so. */
export const ANSWER_MS = 8000;
/** More messages than this in a second come from no drag. */
const MOST = 200;

/** The parts of the state that differ from what the page has. A new map is large, and most changes touch little of it. */
export function changedParts(before: ViewState | null, next: ViewState): Partial<ViewState> | null {
  if (before === null) return next;
  const parts = Object.entries(next).filter(([key, value]) => {
    const old: unknown = before[key as keyof ViewState];
    if (old === value) return false;
    // The frame keeps the large parts as they are while nothing in them changes. The small ones it makes anew.
    return (
      ["facts", "cards", "rooms", "tiles"].includes(key) || JSON.stringify(old) !== JSON.stringify(value)
    );
  });
  return parts.length === 0 ? null : (Object.fromEntries(parts) as Partial<ViewState>);
}

/** What a spot of the page is in the window of kitshn. */
export function atWindow(
  request: ViewRequest,
  { left, top }: { readonly left: number; readonly top: number },
) {
  if ((request.ask !== "menu" && request.ask !== "share") || request.at === undefined) return request;
  return { ...request, at: { x: request.at.x + left, y: request.at.y + top } };
}

/** The requests that kitshn sends nowhere for a page in the background: each one costs a call to the kernel. */
const HIDDEN = { why: "This page is in the background, so kitshn runs no operation for it." } as const;

export interface LineEnds {
  readonly ask: (request: ViewRequest) => Promise<ViewAnswer>;
  /** The page has the state. */
  readonly onAnswer: () => void;
  /** Somebody drags a file or a link over the page. */
  readonly onDrag: () => void;
  /** What lies at the spot of the last question (`at`). */
  readonly onUnder: (of: ViewSubject | null) => void;
}
export function connect(port: MessagePort, ends: LineEnds, now: () => number = Date.now) {
  let times: number[] = [];
  let turn = 0;
  let asked = 0;
  let sent: ViewState | null = null;
  const answerTo = async (value: unknown): Promise<ViewAnswer> => {
    const request = readViewRequest(value);
    if (request === "unknown") return "unknown";
    if (request === "malformed") return "refused";
    if (request.ask === "call" && document.visibilityState === "hidden") return HIDDEN;
    return ends.ask(request);
  };
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!isRecord(data)) return;
    if (data["got"] === turn) ends.onAnswer();
    times = [...times.filter((at) => now() - at < 1000), now()];
    const tooMany = times.length > MOST;
    if (data["drag"] === true && !tooMany) ends.onDrag();
    if (data["of"] === asked && "under" in data) ends.onUnder(subjectIn(data["under"]));
    const { id, request } = data;
    if (typeof id !== "number") return;
    void (tooMany ? Promise.resolve<ViewAnswer>("refused") : answerTo(request))
      // An input that no message to the kernel can carry, such as a number without an end.
      .catch((): ViewAnswer => "refused")
      .then((answer) => port.postMessage({ id, answer }));
  };
  return {
    /** Sends what the page does not have yet, and says whether there was anything. */
    send: (state: ViewState): boolean => {
      const parts = changedParts(sent, state);
      sent = state;
      if (parts === null) return false;
      port.postMessage({ state: parts, turn: ++turn });
      return true;
    },
    /** Asks what lies there, in the window of the page. */
    look: (at: ViewSpot) => port.postMessage({ at, of: ++asked }),
    close: () => port.close(),
  };
}
const subjectIn = (value: unknown): ViewSubject | null => {
  if (!isRecord(value)) return null;
  if (typeof value["cardId"] === "string") return { cardId: value["cardId"] } as ViewSubject;
  return typeof value["roomId"] === "string" ? ({ roomId: value["roomId"] } as ViewSubject) : null;
};

export const HELLO = { kitshn: "view", contract: VIEW_CONTRACT } as const;
export type Ask = ViewProps["ask"];
