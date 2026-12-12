// Where the Approval UI reads Asks and sends answers. `httpSource` talks to the Worker; demo.ts fakes it.
import {
  higherLevel,
  type AskId,
  type CardId,
  type OpResult,
  type Requirement,
  type RoomId,
  type WireId,
} from "@kitshn/core/client";
import { KernelReadError, decodeAsk, getJson, isRecord, type KernelAsk } from "../lib/kernel.ts";
import { callOp, preparePasskeyOnClick, probePasskeySession } from "../lib/op.ts";
import { connectLive, liveUrl } from "../lib/ws.ts";
import { defaultChoice, type AskAnswer, type AskState, type AskView } from "./model.ts";

export interface AnswerOptions {
  readonly passkey: boolean;
  /** The page is closing: the request must outlive it. */
  readonly keepalive: boolean;
}

export interface AskSource {
  /** The approver's queue of Asks. It holds `askId` when that Ask still exists. */
  readonly load: (askId: AskId) => Promise<readonly AskView[]>;
  readonly answer: (input: AskAnswer, options: AnswerOptions) => Promise<OpResult<"ask.answer">>;
  readonly revoke: (wireId: WireId) => Promise<OpResult<"wire.delete">>;
  /**
   * Calls `onAsk` when another tab or approver changes an Ask, and with each pending Ask after a graph change, so its
   * machine choices stay live. Returns the unsubscribe.
   */
  readonly subscribe: (onAsk: (ask: AskView) => void) => () => void;
  /** Checks the passkey login in the background, before a click on a passkey approval. */
  readonly probePasskey?: () => void;
  /** On the stack of a click: opens the passkey login popup when the check saw none, else null (`op.ts`). */
  readonly preparePasskey?: () => Promise<void> | null;
}

/** An answered Ask that names no answerer: the store lost the row of the answer. */
const SOMEONE = "an approver";

/**
 * Limits: the kernel does not tell the viewer who they are, so `byYou` is false, and it keeps no Wire id or scopes
 * of an approval, so the Wire is `unknown` and the scopes show the defaults. Revisit when `askView` carries them.
 */
function stateOf(
  ask: KernelAsk,
  view: Pick<AskView, "card" | "requested" | "choices" | "chosenPlaceId">,
): AskState {
  const by = ask.answeredByName ?? SOMEONE;
  switch (ask.state) {
    case "pending":
    case "expired":
      return { status: ask.state };
    case "denied":
      return { status: "denied", by, byYou: false };
    case "approved":
      return {
        status: "approved",
        by,
        byYou: false,
        choice: { ...defaultChoice(view), duration: ask.chosenDuration ?? view.requested },
        wire: { kind: "unknown" },
      };
  }
}

/** The UI view of a kernel Ask. `askView` names the caller, card and Room, so this needs no `/api/state`. */
export function toAskView(ask: KernelAsk): AskView {
  // The pending requirements are what an approval grants; the rest the caller already holds.
  const shown: readonly Requirement[] =
    ask.pending.length > 0 ? ask.pending.map((entry) => entry.requirement) : ask.requirements;
  if (shown.length === 0) throw new Error(`Ask ${ask.id} has no requirement`);
  const card = ask.cardId === null ? null : { id: ask.cardId as CardId, name: ask.cardName ?? ask.cardId };
  const room = ask.roomId === null ? null : { id: ask.roomId as RoomId, name: ask.roomName ?? ask.roomId };
  const choices = ask.choices?.map((each) => ({ ...each })) ?? null;
  const chosenPlaceId = ask.chosenPlaceId;
  const view = { card, requested: ask.requestedDuration, choices, chosenPlaceId };
  return {
    id: ask.id,
    caller: { id: ask.caller, name: ask.callerName, verifier: ask.callerVerifier },
    approver: ask.approverName,
    card,
    room,
    op: ask.op,
    level: shown.map((need) => need.level).reduce(higherLevel),
    command: ask.text,
    intent: ask.intent,
    requested: view.requested,
    needsPasskey: ask.needsPasskey,
    expiresAt: ask.expiresAt,
    state: stateOf(ask, view),
    placeRunsOn: ask.placeRunsOn,
    choices,
    chosenPlaceId,
    deploy: ask.deploy,
  };
}

/** The pending Asks that this viewer can answer. */
async function readPending(): Promise<readonly KernelAsk[]> {
  const body = await getJson("/api/asks/pending");
  if (!isRecord(body) || !Array.isArray(body.asks)) throw new Error("/api/asks/pending: no asks list");
  return body.asks.map(decodeAsk);
}

/** One Ask, or null when it does not exist for this viewer. */
async function readAsk(askId: AskId): Promise<KernelAsk | null> {
  try {
    return decodeAsk(await getJson(`/api/asks/${encodeURIComponent(askId)}`));
  } catch (error) {
    if (error instanceof KernelReadError && error.status === 404) return null;
    throw error;
  }
}

/** The pending Asks of this viewer as UI views. */
export const pendingAskViews = async (): Promise<readonly AskView[]> => (await readPending()).map(toAskView);

export const httpSource: AskSource = {
  /** The pending queue, with `askId` in front when it is not pending (answered, expired, or the viewer's own). */
  async load(askId) {
    const [pending, one] = await Promise.all([readPending(), readAsk(askId)]);
    const queue = one === null || pending.some((ask) => ask.id === askId) ? pending : [one, ...pending];
    return queue.map(toAskView);
  },
  answer: (input, options) => callOp("ask.answer", input, options),
  revoke: (wireId) => callOp("wire.delete", { wireId }),
  probePasskey: () => void probePasskeySession(),
  preparePasskey: preparePasskeyOnClick,
  subscribe(onAsk) {
    const push = async (askId: AskId, answerable: boolean) => {
      // A new Ask joins the queue only when this viewer can answer it; the caller gets `ask.created` too.
      const ask = answerable ? (await readPending()).find((each) => each.id === askId) : await readAsk(askId);
      if (ask) onAsk(toAskView(ask));
    };
    // One re-read at a time; events during it start one more, so the last read starts after the last change.
    let reading = false;
    let again = false;
    const reread = () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      readPending()
        .then((asks) => asks.forEach((ask) => onAsk(toAskView(ask))))
        .catch((error: unknown) => console.warn("Could not re-read the Asks", error))
        .finally(() => {
          reading = false;
          if (again) {
            again = false;
            reread();
          }
        });
    };
    const connection = connectLive({
      url: liveUrl(window.location),
      onMessage(message) {
        if (isRecord(message) && message.type === "graph.changed") {
          reread();
          return;
        }
        if (!isRecord(message) || typeof message.askId !== "string") return;
        const askId = message.askId as AskId;
        const read =
          message.type === "ask.created"
            ? push(askId, true)
            : message.type === "ask.answered"
              ? push(askId, false)
              : null;
        read?.catch((error: unknown) => console.warn(`Could not read Ask ${askId}`, error));
      },
    });
    return connection.close;
  },
};
