// What somebody opens on this page from outside, such as an agent of its person (`access/screen-calls`). The page decides: it
// opens it with the rights of its person, keeps what they type, and draws the question of a share that asks them. What waits
// for a press stands as a quiet line (`app/ScreenCalls.tsx`), so nothing takes the focus.
import type {
  CardId,
  FromScreen,
  MemberId,
  PageQuestion,
  ScreenCall,
  ScreenDevice,
  ScreenDoes,
  ScreenOutcome,
  ToScreen,
} from "@kitshn/core/client";
import { askPerson, endQuestions, isPausedView, questionWaits } from "./page-questions.ts";
import { idleMs, viewHeld } from "./reload.ts";
import { tabHidden } from "./visible.ts";

/** `want`: "open Shop". `did`: "opened Shop". */
export interface ScreenWords {
  readonly want: string;
  readonly did: string;
}
/** What stood on the page before a call opened something over it. */
export interface ScreenBack {
  readonly name: string;
  /** The card that was open, which a call can open once more. */
  readonly card?: CardId;
  readonly show: () => void;
}
/** What the app gives a call. */
export interface ScreenHost {
  readonly screen: string;
  readonly device: ScreenDevice;
  /** What it does, with the names that this person sees. null: it is not here for them. */
  readonly wordsOf: (does: ScreenDoes) => ScreenWords | null;
  /** The page opens this only on a press, because a browser stops it otherwise. */
  readonly needsPress: (does: ScreenDoes) => boolean;
  /** Somebody typed a search here, which this would take away. */
  readonly takesSearch: (does: ScreenDoes) => boolean;
  /** Returns what it covered, or null where closing it shows that by itself. */
  readonly run: (does: ScreenDoes) => ScreenBack | null;
}

/** A line on the page: something opened a moment ago, or waits for a press. */
export interface ScreenLine {
  readonly id: string;
  readonly from: ScreenCall["from"];
  readonly what: ScreenWords;
  /** The Screen that the call was for. */
  readonly screen: string;
  /** `waits`: `act` opens it. `opened`: `act` goes back to what it covered. `over`: the page shows another Screen now. */
  readonly state: "waits" | "opened" | "over";
  readonly act: ScreenBack | null;
}

/** How long a line waits for a press. One that only says something leaves by itself (`Toast`). */
export const WAITS_MS = 10 * 60_000;
/** The way back to what a call covered. After that, somebody is somewhere else. */
const BACK_MS = 60_000;
/** More would only wear somebody down. An older one goes. */
const MOST = 3;

let host: ScreenHost | null = null;
let lines: readonly ScreenLine[] = [];
const listeners = new Set<() => void>();
const set = (next: readonly ScreenLine[]) => {
  lines = next;
  for (const listener of listeners) listener();
};
export const screenLines = () => lines;
export function watchScreenLines(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const dropLine = (id: string) => set(lines.filter((each) => each.id !== id));
export const dropLinesOf = (from: MemberId) => set(lines.filter((each) => each.from.id !== from));
function addLine(line: ScreenLine) {
  // The same again, or what it opened before, takes the place of its line.
  const rest = lines.filter(
    (each) => each.from.id !== line.from.id || (each.state === "waits" && each.what.want !== line.what.want),
  );
  set([...rest, line].slice(-MOST));
  if (line.act !== null) setTimeout(() => dropLine(line.id), line.state === "waits" ? WAITS_MS : BACK_MS);
}

/**
 * What waits for another Screen than this one is over: a call names its Screen, and its share is for that one. The line says
 * so in place of its button, and a question gets a no.
 */
function endOthers(screen: string): void {
  if (lines.some((each) => each.state === "waits" && each.screen !== screen))
    set(
      lines.map((each) =>
        each.state === "waits" && each.screen !== screen ? { ...each, state: "over", act: null } : each,
      ),
    );
  endQuestions(({ caller, target }) => caller !== undefined && target.name !== screen);
}
/** The app takes calls from here on. Returns how it stops. */
export function hostScreen(next: ScreenHost): () => void {
  host = next;
  endOthers(next.screen);
  return () => {
    if (host === next) host = null;
  };
}

const TYPES = /^(?:INPUT|TEXTAREA|SELECT)$/;
/** Somebody is in the middle of something that this would take away or cover. */
function isBusy(): boolean {
  const at = document.activeElement;
  const types =
    at instanceof HTMLElement &&
    (at.isContentEditable || (TYPES.test(at.tagName) && (at as HTMLInputElement).value !== ""));
  return types || viewHeld() || questionWaits() || document.querySelector("dialog[open]") !== null;
}

function questionOf({ call, screen, from, asks }: ScreenCall, { want }: ScreenWords): PageQuestion {
  const what = want.charAt(0).toUpperCase() + want.slice(1);
  return {
    change: call,
    view: null,
    caller: from,
    op: "screen.open",
    text: what,
    decision: {
      headline: what,
      lines: [{ kind: "detail", text: "It opens on this page alone, and only what you may see yourself." }],
      undo: "nothing",
      access: "none",
    },
    target: { kind: "card", name: screen },
    quiet: asks?.quiet ?? [],
  };
}

function act(call: ScreenCall): ScreenOutcome {
  const { from, does, asks } = call;
  if (host === null || host.screen !== call.screen)
    return { result: "refused", why: "The page shows another Screen now." };
  if (isPausedView(from.id)) return { result: "refused", why: "Its person paused this caller on that page." };
  const what = host.wordsOf(does);
  if (what === null) return { result: "refused", why: "This is not there for the person at the page." };
  const { call: id, screen } = call;
  const run = () => {
    // Its person can look at another Screen by now.
    if (host?.screen !== screen) return;
    addLine({ id, from, what, screen, state: "opened", act: host.run(does) });
  };
  const wait = (why: string): ScreenOutcome => {
    addLine({ id, from, what, screen, state: "waits", act: { name: what.want, show: run } });
    return { result: "waits", why };
  };
  if (isBusy() || host.takesSearch(does))
    return wait("The person is in the middle of something. A line on their page offers it.");
  if (host.needsPress(does))
    return wait("A browser opens an address only after a press. A line on the page offers it.");
  if (asks) {
    void askPerson(questionOf(call, what)).then((yes) => yes && run());
    return { result: "waits", why: "The page asks its person first." };
  }
  run();
  return { result: "opened" };
}

/** Answers kitshn. A page that shows no Screen yet says nothing, so the call goes elsewhere. */
export function hearScreen(message: ToScreen, reply: (answer: FromScreen) => void): void {
  if (message.type === "screen.do") return reply({ type: "screen.did", call: message.call, ...act(message) });
  if (host === null) return;
  const { screen, device } = host;
  reply({ type: "screen.here", call: message.call, screen, device, inFront: !tabHidden(), idleMs: idleMs() });
}
