// The Ask queue of `?demo=1`, shared by the map (its Inbox and pending moves) and `/ask/<askId>?demo=1` through
// localStorage, so an Ask that the demo map makes waits in both, and an answer in one shows in the other. The map
// starts a new queue each time it loads, as its demo map starts fresh.
import type { AskView } from "./model.ts";

const KEY = "kitshn.demo.asks";

export type DemoAnswer = "approved" | "denied";

export interface DemoQueue {
  /** The Asks that the demo map made in this session, oldest first. */
  readonly made: readonly AskView[];
  /** The answers given so far, by Ask id: an answered Ask leaves the queue. */
  readonly answers: Readonly<Record<string, DemoAnswer>>;
}

const EMPTY: DemoQueue = { made: [], answers: {} };

const isQueue = (value: unknown): value is DemoQueue =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as DemoQueue).made) &&
  typeof (value as DemoQueue).answers === "object" &&
  (value as DemoQueue).answers !== null;

/** The stored queue. A blocked or broken storage reads as an empty queue: the demo then works per page. */
export function readDemoQueue(): DemoQueue {
  try {
    const raw = localStorage.getItem(KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    return isQueue(value) ? value : EMPTY;
  } catch {
    return EMPTY;
  }
}

function write(queue: DemoQueue) {
  try {
    localStorage.setItem(KEY, JSON.stringify(queue));
  } catch {
    // A full or blocked storage keeps the queue of this page only.
  }
}

export const resetDemoQueue = () => write(EMPTY);

export function addDemoAsk(ask: AskView) {
  const queue = readDemoQueue();
  write({ ...queue, made: [...queue.made, ask] });
}

export function answerDemoAsk(askId: string, answer: DemoAnswer) {
  const queue = readDemoQueue();
  write({ ...queue, answers: { ...queue.answers, [askId]: answer } });
}

/** The Asks of `asks` that no one answered in this demo session. */
export const unanswered = (asks: readonly AskView[], queue: DemoQueue = readDemoQueue()) =>
  asks.filter((ask) => queue.answers[ask.id] === undefined);

/** Whether a change of storage in another tab is a change of the demo queue. */
export const isDemoQueueEvent = (event: StorageEvent) => event.key === KEY;
