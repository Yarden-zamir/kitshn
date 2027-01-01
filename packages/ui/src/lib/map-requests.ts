import { operationSet, requestEnd, wentAhead, type RequestView } from "@kitshn/core/client";
import { ASKED, isPasskeyRefusal, type PluginOpResult } from "./op.ts";
import { REQUEST_CLOSED, REQUEST_DENIED, REQUEST_TAKEN_BACK, waitingChanges } from "./waiting.ts";

/** `retry`: null for a call whose answer somebody must see, so they send it again themselves. */
type Pending = {
  op?: string;
  retry: (() => Promise<PluginOpResult>) | null;
  /** A read shows its answer in one place, so it hears there how the request goes. */
  reader?: Reader;
  /** The dialog that sent the change. */
  dialog?: AskingDialog | undefined;
};
export interface Reader {
  /** Who approved and who still has to. */
  readonly waits: (text: string) => void;
  readonly ready: () => void;
  readonly closed: () => void;
  /** This page does not hear about the request any more. */
  readonly lost: () => void;
}
/** What a dialog shows in place of its form while its change waits. */
export interface Wait {
  readonly id: string;
  readonly text: string;
  /** Nothing goes out from this page any more, also after the approvals. null: nothing waits to go out. */
  readonly stop: (() => void) | null;
}
export interface AskingDialog {
  /** It shows by itself how a change goes on after its approval. */
  readonly goesOn: boolean;
  /** Its change went out after the approval, and here come its next steps. Missing: that was all of it. */
  readonly went?: (() => void) | undefined;
  /** How many of its changes have no answer yet. */
  readonly sends: (more: 1 | -1) => void;
  /** An answer took so long that the person could leave. */
  late: boolean;
  /** null: the form is back, because the person has to send it again. */
  readonly show: (wait: Wait | null) => void;
  readonly close: () => void;
}
/** The open dialogs, the topmost last. */
const dialogs: AskingDialog[] = [];
export function dialogOpens(dialog: AskingDialog): () => void {
  dialogs.push(dialog);
  return () => void dialogs.splice(dialogs.indexOf(dialog), 1);
}
/** The general notice of the map. */
let tellMap: ((text: string) => void) | undefined;
export function onLateAnswer(tell: (text: string) => void): () => void {
  tellMap = tell;
  return () => {
    if (tellMap === tell) tellMap = undefined;
  };
}
/** What the map says of work whose dialog somebody left before it ended. */
export const tellLate = (text: string) => tellMap?.(text);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The open dialog sends a change, so it stays until the answer. Whoever left because that took too long reads on the map
 * how it ended. `refused`: why the answer is a refusal, or null.
 */
export async function dialogSends<T>(work: Promise<T>, refused: (answer: T) => string | null): Promise<T> {
  const dialog = dialogs.at(-1);
  const tell = (text: string) => {
    if (dialog?.late && !dialogs.includes(dialog)) tellLate(text);
  };
  const failed = (why: string) => tell(`The change that you did not wait for did not go through: ${why}`);
  dialog?.sends(1);
  try {
    const answer = await work;
    const why = refused(answer);
    if (why === null) tell("The change that you did not wait for went through.");
    else failed(why);
    return answer;
  } catch (error) {
    failed(messageOf(error));
    throw error;
  } finally {
    dialog?.sends(-1);
  }
}
const LOST =
  "This page does not hear about the request any more. Once everybody approved, do the same again: nobody is asked twice.";

/** Whose changes still waited as the page stopped following their requests. */
let lostOf: string | undefined;

/** A place that shows how a change goes on, instead of the notice of the map. It only listens: the change waits without it. */
export interface Listener {
  readonly waits: (text: string) => void;
  /** `how`: what is true now, in the words of the map. */
  readonly ended: (how: string) => void;
  /** The page does not hear of the request, or not any more. */
  readonly lost: () => void;
  /** The place can be out of sight, so the notice of the map says it too. */
  readonly beside?: true;
}
const listeners = new Map<string, Listener>();
/** What this page heard of each request last, for a place that comes later. */
const heard = new Map<string, readonly ["waits" | "ended", string]>();
/** false: no place shows it, so the notice of the map does. */
function tellPlace(id: string, now: "waits" | "ended", text: string): boolean {
  heard.set(id, [now, text]);
  const place = listeners.get(id);
  place?.[now](text);
  return place !== undefined && !place.beside;
}
/** Nothing that this page heard of it counts any more. */
function loseTouch(id: string) {
  heard.delete(id);
  listeners.get(id)?.lost();
}
export function listenTo(id: string, listener: Listener): () => void {
  listeners.set(id, listener);
  const last = heard.get(id);
  if (last) listener[last[0]](last[1]);
  else if (!waiting.has(id)) listener.lost();
  return () => {
    if (listeners.get(id) === listener) listeners.delete(id);
  };
}
/** Its person took it back here, so nobody has to hear how it ended. */
export const waitsNoMore = (id: string) => void waiting.end(id);

/** Follows a request until somebody answers it. The function that it gives back ends that. */
type Watch = (id: string, operation: Pending) => () => void;
let watch: Watch | undefined;
/** The operations of the current login that wait for an answer. */
let waiting = waitingChanges<Pending>();

/** A change waits for somebody's answer, so even a hidden tab must hear it and finish the change. */
export const mapRequestsWait = () => waiting.entries().length > 0;

// Capture before sending. A response that arrives after a login switch must
// never register work under the new account.
export const mapRequestWatcher = (): Watch | undefined => {
  const [to, dialog] = [watch, dialogs.at(-1)];
  return to && ((id, operation) => to(id, { dialog, ...operation }));
};

const list = (names: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
function readerText({ rows }: RequestView) {
  const names = (answered: boolean) =>
    rows.flatMap((row) => (row.kind === "approval" && row.answered === answered ? [row.label] : []));
  const [gave, open] = [names(true), names(false)];
  if (open.length === 0) return "Verify this request in your Inbox.";
  return gave.length > 0
    ? `${list(gave)} approved. Still waiting for ${list(open)}.`
    : `Waiting for ${list(open)} to approve.`;
}

/** How a request ended that this page waited for. kitshn carries some changes out itself, such as a share by address. */
const endOf = (view: RequestView | undefined) =>
  view?.state === "denied"
    ? REQUEST_DENIED
    : view?.state === "cancelled"
      ? REQUEST_TAKEN_BACK
      : view?.state === "consumed" && wentAhead(view.ran)
        ? "Everybody approved, and it went ahead."
        : (view && view.state !== "ready" && requestEnd(view, Date.now())) || REQUEST_CLOSED;
const APPLIED = "Change applied.";
const THEN = "It happens by itself after that, while this tab stays open.";
/** The last approval makes these, wherever their caller is then. */
const BY_ITSELF = operationSet(
  "wire.set",
  "wire.share",
  "wire.delete",
  "verification.set",
  "organize.createRoomAndMove",
);
const thenOf = ({ op, retry }: Pending) =>
  op !== undefined && BY_ITSELF.has(op)
    ? "It happens by itself after that."
    : retry
      ? THEN
      : "After that, send it again here.";

/** Whom a change waits for, and what happens then. */
function waitingText({ rows }: RequestView, operation: Pending) {
  const open = rows.filter((row) => !row.answered);
  const names = open.flatMap((row) => (row.kind === "approval" ? [row.label] : []));
  const who = list(names);
  return names.length === 0
    ? `Verify this change in your Inbox. ${thenOf(operation)}`
    : `Waiting for ${who} to approve. ${thenOf(operation)}`;
}

/** Why kitshn did not make a change that everybody approved, in its own words. */
function whyNot(result: Exclude<PluginOpResult, { ok: true }>): string {
  if (!("error" in result)) return ASKED;
  // kitshn names an address for a program here. Sent again, the page asks for the passkey by itself.
  if (isPasskeyRefusal(result)) return "This needs your passkey once more. Do the same again to use it.";
  const { code, message } = result.error;
  return code === "internal" ? `${message} Check the map before trying again.` : message;
}
const NOT_TWICE = "If you do the same again, nobody is asked a second time.";
/** The reason does not wait longer than this for what the request does now. */
const STILL_READY_MS = 3000;

export function watchMapRequests(
  member: string,
  refresh: () => void,
  finish: (message: string) => void,
  /** Whether the approvals of this request still wait for their change. */
  stillReady: (id: string) => Promise<boolean> = () => Promise.resolve(false),
) {
  // Only the same person hears that their change does not go out any more.
  if (lostOf === member) finish(LOST);
  lostOf = undefined;
  const mine: typeof waiting = waitingChanges();
  const told = new Set<string>();
  waiting = mine;
  const waitsFor = (id: string) => mine.entries().find(([each]) => each === id)?.[1];
  /** What the dialog of a change does now. false: it is not open any more. */
  const inDialog = ({ dialog, reader }: Pending, act: (dialog: AskingDialog) => void) => {
    if (!dialog || dialog.goesOn || reader || !dialogs.includes(dialog)) return false;
    act(dialog);
    return true;
  };
  const show = (id: string, operation: Pending, text: string) =>
    inDialog(operation, (dialog) =>
      dialog.show({
        id,
        text,
        stop: () => {
          if (waitsFor(id) === operation) mine.end(id);
        },
      }),
    );
  const refused = async (id: string, result: Exclude<PluginOpResult, { ok: true }>) => {
    const why = whyNot(result);
    const ready =
      !isPasskeyRefusal(result) &&
      (await Promise.race([
        stillReady(id).catch(() => false),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), STILL_READY_MS)),
      ]));
    if (watch === register) finish(ready ? `${why} ${NOT_TWICE}` : why);
  };
  const register: Watch = (id, operation) => {
    const before = waitsFor(id);
    // A place on the page that shows the answer itself takes over from the general notice.
    if (watch !== register || (before && !operation.reader)) return () => {};
    if (before) inDialog(before, (dialog) => dialog.show(null));
    mine.add(id, operation);
    show(id, operation, `Waiting for approval. ${thenOf(operation)}`);
    refresh();
    return () => {
      if (waitsFor(id) === operation) mine.end(id);
    };
  };
  watch = register;
  return {
    /** The requests that this page waits for. One that is over tells how it ended only when somebody asks for it. */
    waits: () => mine.entries().map(([id]) => id),
    update(requests: readonly RequestView[]) {
      if (watch !== register) return;
      for (const [id, operation] of mine.entries()) {
        const view = requests.find((r) => r.id === id);
        const exact =
          view &&
          (operation.op ?? view.op) === view.op &&
          view.caller === member &&
          view.expiresAt > Date.now();
        const { reader } = operation;
        if (reader && exact && view.state === "pending") {
          reader.waits(readerText(view));
          continue;
        }
        if (reader) {
          mine.end(id);
          if (exact && view.state === "ready") reader.ready();
          else reader.closed();
          continue;
        }
        if (exact && view.state === "pending") {
          const text = waitingText(view, operation);
          if (tellPlace(id, "waits", readerText(view))) continue;
          // Once in one place: a notice would stay after Stop waiting.
          if (show(id, operation, text)) continue;
          if (!told.has(id)) finish(text);
          told.add(id);
          continue;
        }
        if (!exact || view.state !== "ready") {
          mine.end(id);
          const how = endOf(view);
          if (tellPlace(id, "ended", how)) continue;
          inDialog(operation, (dialog) => dialog.close());
          finish(how);
          continue;
        }
        const { retry } = operation;
        if (!retry) {
          mine.end(id);
          inDialog(operation, (dialog) => dialog.show(null));
          finish("Everybody approved. Send it again now: the answer shows only once.");
          continue;
        }
        inDialog(operation, (dialog) => dialog.close());
        mine.end(id, () =>
          retry().then(
            (result) => {
              const { dialog } = operation;
              if (result.ok && tellPlace(id, "ended", APPLIED)) return;
              if (result.ok && dialog?.went && dialogs.includes(dialog)) dialog.went();
              else if (watch === register) {
                if (result.ok) finish(APPLIED);
                else {
                  loseTouch(id);
                  return refused(id, result);
                }
              }
            },
            () => {
              loseTouch(id);
              if (watch === register) finish("No reply. Check the map before trying again.");
            },
          ),
        );
      }
    },
    close() {
      const left = mine.entries();
      mine.clear();
      if (watch === register) watch = undefined;
      for (const [id, operation] of left) {
        operation.reader?.lost();
        loseTouch(id);
        inDialog(operation, (dialog) => dialog.show({ id, text: LOST, stop: null }));
      }
      if (left.some(([, { reader }]) => !reader)) lostOf = member;
    },
  };
}
