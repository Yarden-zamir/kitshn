// What somebody opens on this page from outside, such as an agent of its person (`access/screen-calls`). The page decides: it
// opens it with the rights of its person, keeps what they type, and draws the question of a share that asks them. What waits
// for a press stands as a quiet line (`app/ScreenCalls.tsx`), so nothing takes the focus.
import type {
  FromScreen,
  MemberId,
  PageQuestion,
  ScreenCall,
  ScreenDevice,
  ScreenDoes,
  ScreenOutcome,
  ToScreen,
} from "@kitshn/core/client";
import { askPerson, isPausedView, questionWaits } from "./page-questions.ts";
import { idleMs, viewHeld } from "./reload.ts";
import { tabHidden } from "./visible.ts";

/** `want`: "open Shop". `did`: "opened Shop". */
export interface ScreenWords {
  readonly want: string;
  readonly did: string;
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
  readonly run: (does: ScreenDoes) => void;
}

/** A line on the page: something opened a moment ago, or waits for a press. */
export interface ScreenLine {
  readonly id: string;
  readonly from: ScreenCall["from"];
  readonly what: ScreenWords;
  /** null: it is open already. */
  readonly open: (() => void) | null;
}

/** How long a line says that something opened, and how long one waits. */
export const SAID_MS = 8_000;
export const WAITS_MS = 10 * 60_000;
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
function addLine(line: ScreenLine, ms: number) {
  // The same again, or what it opened before, takes the place of its line.
  const rest = lines.filter(
    (each) => each.from.id !== line.from.id || (each.open !== null && each.what.want !== line.what.want),
  );
  set([...rest, line].slice(-MOST));
  setTimeout(() => dropLine(line.id), ms);
}

/** The app takes calls from here on. Returns how it stops. */
export function hostScreen(next: ScreenHost): () => void {
  host = next;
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
      undo: null,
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
  const run = () => {
    host?.run(does);
    addLine({ id: call.call, from, what, open: null }, SAID_MS);
  };
  const wait = (why: string): ScreenOutcome => {
    addLine({ id: call.call, from, what, open: run }, WAITS_MS);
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
