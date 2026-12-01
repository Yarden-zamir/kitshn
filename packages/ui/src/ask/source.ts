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
import {
  KernelReadError,
  decodeAsk,
  decodeState,
  getJson,
  isRecord,
  type KernelAsk,
  type KernelState,
} from "../lib/kernel.ts";
import { callOp } from "../lib/op.ts";
import { connectLive, liveUrl } from "../lib/ws.ts";
import { cardFace } from "../rooms/face.ts";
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
  /** Calls `onAsk` when another tab or approver changes an Ask. Returns the unsubscribe. */
  readonly subscribe: (onAsk: (ask: AskView) => void) => () => void;
}

/** The kernel Ask view does not name who answered. */
const SOMEONE = "an approver";

function stateOf(ask: KernelAsk, view: Pick<AskView, "card" | "requested">): AskState {
  switch (ask.state) {
    case "pending":
    case "expired":
      return { status: ask.state };
    case "denied":
      return { status: "denied", by: SOMEONE, byYou: false };
    case "approved":
      return {
        status: "approved",
        by: SOMEONE,
        byYou: false,
        choice: defaultChoice(view),
        wire: { kind: "unknown" },
      };
  }
}

/**
 * The UI view of a kernel Ask. The names come from the viewer's `/api/state`; a Member, card or Room that the viewer
 * does not see shows its id. Limit: the kernel view has no reason and no requested window, so those show as none and
 * `once`. Revisit when `askView` (packages/edge/src/v3/kernel/asks.ts) carries them.
 */
export function toAskView(ask: KernelAsk, state: KernelState): AskView {
  // The pending requirements are what an approval grants; the rest the caller already holds.
  const shown: readonly Requirement[] =
    ask.pending.length > 0 ? ask.pending.map((entry) => entry.requirement) : ask.requirements;
  const [main] = shown;
  if (main === undefined) throw new Error(`Ask ${ask.id} has no requirement`);
  const roomNamed = (id: RoomId) => ({
    id,
    name: state.rooms.find((room) => room.id === id)?.name ?? id,
  });
  let card: AskView["card"] = null;
  let room: AskView["room"];
  if (main.targetKind === "card") {
    const found = state.cards.find((each) => each.id === main.targetId);
    card = { id: main.targetId as CardId, name: found ? cardFace(found).title : main.targetId };
    room = found ? roomNamed(found.roomId) : null;
  } else room = roomNamed(main.targetId);

  const caller = state.members.find((member) => member.id === ask.caller);
  const view = { card, requested: "once" } as const;
  return {
    id: ask.id,
    caller: {
      id: ask.caller,
      name: caller?.name ?? ask.caller,
      verifier: caller?.kind === "leaf" ? caller.verifier : null,
    },
    card,
    room,
    op: ask.op,
    level: shown.map((need) => need.level).reduce(higherLevel),
    command: ask.text,
    reason: null,
    requested: view.requested,
    needsPasskey: ask.pending.some((entry) => entry.needsPasskey),
    expiresAt: ask.expiresAt,
    state: stateOf(ask, view),
  };
}

const readState = async () => decodeState(await getJson("/api/state"));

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

/**
 * The pending Asks of this viewer as UI views. Limit: each read also reads the whole `/api/state` for the names,
 * which the Rooms app has already. Revisit when `askView` carries the names, or on slow phones.
 */
export async function pendingAskViews(): Promise<readonly AskView[]> {
  const [pending, state] = await Promise.all([readPending(), readState()]);
  return pending.map((ask) => toAskView(ask, state));
}

export const httpSource: AskSource = {
  /** The pending queue, with `askId` in front when it is not pending (answered, expired, or the viewer's own). */
  async load(askId) {
    const [pending, one, state] = await Promise.all([readPending(), readAsk(askId), readState()]);
    const queue = one === null || pending.some((ask) => ask.id === askId) ? pending : [one, ...pending];
    return queue.map((ask) => toAskView(ask, state));
  },
  answer: (input, options) => callOp("ask.answer", input, options),
  revoke: (wireId) => callOp("wire.delete", { wireId }),
  subscribe(onAsk) {
    const push = async (askId: AskId, answerable: boolean) => {
      // A new Ask joins the queue only when this viewer can answer it; the caller gets `ask.created` too.
      const [ask, state] = await Promise.all([
        answerable
          ? readPending().then((list) => list.find((each) => each.id === askId) ?? null)
          : readAsk(askId),
        readState(),
      ]);
      if (ask !== null) onAsk(toAskView(ask, state));
    };
    const connection = connectLive({
      url: liveUrl(window.location),
      onMessage(message) {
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
