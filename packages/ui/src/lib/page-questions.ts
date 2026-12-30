// The questions to the person at this page (`access/person-at-page`). kitshn sends a question in place of an answer, one after
// the other shows here, and only a yes sends the call again. Whatever ends the page or the view ends its questions with no.
import { doneWords, type MemberId, type PageQuestion } from "@kitshn/core/client";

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
  /** Nobody pressed for it, such as for a view that works by itself. It stands as a line until somebody looks. */
  readonly quiet: boolean;
  readonly answer: (yes: boolean) => void;
  /** Asks kitshn once more without a yes, because a new share can cover it. null: whoever asked cannot. */
  readonly resend: (() => void) | null;
}
/** `again`: ask kitshn once more. */
type Answer = boolean | "again";
interface Asked {
  readonly again?: boolean;
  readonly quiet?: boolean;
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

/** What a view hears after a no. Whoever said it knows, so the page shows them nothing. */
export const SAID_NO = "You said no, so nothing changed.";
export class SaidNo extends Error {
  constructor() {
    super(SAID_NO);
  }
}

const confirmed = new WeakMap<object, PageQuestion>();
/** The question behind this answer of a call, where the person at the page said yes to it. */
export const confirmedBy = (answer: object): PageQuestion | undefined => confirmed.get(answer);
/** What came of a yes, for its person: "Restarted Shop." A Job goes on after the answer. null: it did not run. */
export function didWords({ op, target }: PageQuestion, result: object): string | null {
  if (!("ok" in result) || result.ok !== true) return null;
  const data = "data" in result ? result.data : null;
  const job = typeof data === "object" && data !== null && "jobId" in data;
  return doneWords(op, target.name, job);
}

/**
 * Sends a call, and once more for each yes of the person at the page. `questionIn`: what kitshn asks in an answer.
 * `send` gets the yes. `quiet`: nobody pressed for the call. Throws `SaidNo`.
 */
export async function untilYes<T extends object | null>(
  send: (yes: string | undefined) => Promise<T>,
  questionIn: (answer: T) => PageQuestion | undefined,
  { first, quiet = false }: { readonly first?: string | undefined; readonly quiet?: boolean } = {},
): Promise<T> {
  let said: PageQuestion | undefined;
  for (let yes = first; ;) {
    const answer = await send(yes);
    const question = questionIn(answer);
    if (question === undefined) {
      if (said && answer) confirmed.set(answer, said);
      return answer;
    }
    const heard = await ask(question, { again: yes !== undefined, quiet: quiet && said === undefined }, true);
    if (heard === false) throw new SaidNo();
    said = heard === true ? question : undefined;
    yes = said?.change;
  }
}

/** Asks whoever is at the page. false: they said no, or nobody can answer. */
export const askPerson = async (question: PageQuestion, asked: Asked = {}): Promise<boolean> =>
  (await ask(question, asked, false)) === true;

function ask(
  question: PageQuestion,
  { again = false, quiet = false }: Asked,
  resends: boolean,
): Promise<Answer> {
  const view = askerOf(question)?.id;
  const waiting = open.filter((each) => askerOf(each.question)?.id === view).length;
  if (hosts === 0 || waiting >= MOST || (view !== undefined && paused.has(view)))
    return Promise.resolve(false);
  return new Promise((resolve) => {
    const id = ++count;
    const answer = (heard: Answer) => {
      if (!open.some((each) => each.id === id)) return;
      open = open.filter((each) => each.id !== id);
      resolve(heard);
      emit();
    };
    const next = { id, question, again, quiet, answer, resend: resends ? () => answer("again") : null };
    // Whoever just said yes reads on where they were.
    open = again ? [next, ...open] : [...open, next];
    emit();
  });
}

const fromSame = (one: PageQuestion) => (each: OpenQuestion) =>
  askerOf(each.question)?.id === askerOf(one)?.id;
/** A new share stands. What it covers runs now, and the rest asks again. */
export function resendLike({ id, question }: OpenQuestion): void {
  for (const each of open.filter(fromSame(question))) if (each.id !== id) each.resend?.();
}
/** Its person looks at what stands as a line, so all of the same view comes as questions. */
export function lookAt({ question }: OpenQuestion): void {
  const same = fromSame(question);
  open = open.map((each) => (same(each) ? { ...each, quiet: false } : each));
  emit();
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
