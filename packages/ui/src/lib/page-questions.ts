// The questions to the person at this page (`access/person-at-page`). kitshn sends a question in place of an answer, one after
// the other shows here, and only a yes sends the call again. Whatever ends the page or the view ends its questions with no.
import type { MemberId, PageQuestion } from "@kitshn/core/client";

/** This page, until it reloads. A yes on it counts for no other one. */
export const PAGE_ID = crypto.randomUUID();
const KEPT = "kitshn-paused-views";
/** More of one view would only wear its reader down, so the rest gets a no at once. */
const MOST = 50;

export interface OpenQuestion {
  readonly id: number;
  readonly question: PageQuestion;
  /** Somebody said yes to it, and something of it was another one by then. */
  readonly again: boolean;
  readonly answer: (yes: boolean) => void;
}

/** Who asks: a view, or a caller from outside. undefined: a share of the person themselves. */
export const askerOf = ({ caller, view }: PageQuestion) => caller ?? view ?? undefined;

let open: readonly OpenQuestion[] = [];
let paused: ReadonlySet<string> = new Set(readPaused());
let count = 0;
/** How many places draw the questions. Without one nobody could answer. */
let hosts = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export const openQuestions = () => open;
/** Somebody reads a question, so nothing hangs. */
export const questionWaits = () => open.length > 0;
export function watchQuestions(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export function hostQuestions(): () => void {
  hosts += 1;
  return () => {
    hosts -= 1;
    if (hosts === 0) endQuestions(() => true);
  };
}

/** The words after a no. Nothing ran, so there is nothing to take back. */
export class SaidNo extends Error {
  constructor() {
    super("You said no, so nothing changed.");
  }
}

/**
 * Sends a call, and once more for each yes of the person at the page. `questionIn`: what kitshn asks in an answer.
 * `send` gets the yes. Throws `SaidNo`.
 */
export async function untilYes<T>(
  send: (yes: string | undefined) => Promise<T>,
  questionIn: (answer: T) => PageQuestion | undefined,
  first?: string,
): Promise<T> {
  for (let again = false, yes = first; ; again = true) {
    const answer = await send(yes);
    const question = questionIn(answer);
    if (question === undefined) return answer;
    if (!(await askPerson(question, again))) throw new SaidNo();
    yes = question.change;
  }
}

/** Asks whoever is at the page. false: they said no, or nobody can answer. */
export function askPerson(question: PageQuestion, again = false): Promise<boolean> {
  const view = askerOf(question)?.id;
  const waiting = open.filter((each) => askerOf(each.question)?.id === view).length;
  if (hosts === 0 || waiting >= MOST || (view !== undefined && paused.has(view)))
    return Promise.resolve(false);
  return new Promise((resolve) => {
    const id = ++count;
    const answer = (yes: boolean) => {
      if (!open.some((each) => each.id === id)) return;
      open = open.filter((each) => each.id !== id);
      resolve(yes);
      emit();
    };
    const next = { id, question, again, answer };
    // Whoever just said yes reads on where they were.
    open = again ? [next, ...open] : [...open, next];
    emit();
  });
}

/** Answers with no, such as for a view that is not on the page any more. */
export function endQuestions(which: (question: PageQuestion) => boolean): void {
  for (const each of open) if (which(each.question)) each.answer(false);
}

/** A reload is no way around a pause. It ends with this tab. */
function readPaused(): readonly string[] {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(KEPT) ?? "[]");
    return Array.isArray(kept) ? kept.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
/** `view`: a view, or a caller from outside. */
export const isPausedView = (view: MemberId) => paused.has(view);
/** In this tab the view asks for nothing until its person lets it go on. */
export function pauseView(view: MemberId, on = true): void {
  const next = new Set(paused);
  if (on) next.add(view);
  else next.delete(view);
  paused = next;
  try {
    sessionStorage.setItem(KEPT, JSON.stringify([...paused]));
  } catch {
    // Then it lasts until a reload.
  }
  if (on) endQuestions((question) => askerOf(question)?.id === view);
  emit();
}
