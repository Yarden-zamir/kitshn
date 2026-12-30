// Where the Approval UI reads Asks and sends answers. `httpSource` talks to the Worker; demo.ts fakes it.
import {
  ends,
  higherLevel,
  movedBy,
  targetKey,
  type AskDecision,
  type AskId,
  type CardId,
  type OpResult,
  type Requirement,
  type RoomId,
  isRecord,
  visibleText,
} from "@kitshn/core/client";
import { identityEnabled } from "../lib/identity-enabled.ts";
import { KernelReadError, decodeAsk, getJson, type KernelAsk } from "../lib/kernel.ts";
import { callOp, isPasskeyRefusal, preparePasskeyOnClick, probePasskeySession } from "../lib/op.ts";
import { connectLive, liveUrl } from "../lib/ws.ts";
import { decisionOf } from "./consequences.ts";
import {
  defaultChoice,
  type AskAnswer,
  type AskState,
  type Grants,
  type Choice,
  type AskView,
  type WaitingRun,
} from "./model.ts";
import { loginExpired, loginWorks } from "../lib/reload.ts";
import { tabHidden, whenVisible } from "../lib/visible.ts";

export interface AnswerOptions {
  readonly passkey: boolean;
  /** The page is closing: the request must outlive it. */
  readonly keepalive: boolean;
}

/** For direct gestures only. Delayed answers need another click before changing routes. */
export async function answerAsk(source: AskSource, input: AskAnswer, options: AnswerOptions) {
  const result = await source.answer(input, options);
  if (!options.passkey && !options.keepalive && isPasskeyRefusal(result))
    return source.answer(input, { passkey: true, keepalive: false });
  return result;
}

export interface AskSource {
  /** Why `load` did not find its request, in the words of kitshn. */
  readonly noSuch?: () => string | null;
  readonly requests?: import("./RequestInbox.tsx").RequestSource;
  /** The approver's queue of Asks. It holds `askId` when that Ask still exists. */
  readonly load: (askId: AskId) => Promise<readonly AskView[]>;
  readonly answer: (input: AskAnswer, options: AnswerOptions) => Promise<OpResult<"ask.answer">>;
  readonly revoke: (askId: AskId, passkey?: boolean) => Promise<OpResult<"ask.answer">>;
  /**
   * Calls `onAsk` when another tab or approver changes an Ask, and with each pending Ask after a graph change, so its
   * machine choices stay live. `shown` names the Asks that the page shows as pending: one that left the pending list
   * while the tab was hidden or offline gets its answer too. Returns the unsubscribe.
   */
  readonly subscribe: (
    onAsk: (ask: AskView) => void,
    opened?: AskId,
    shown?: () => readonly AskId[],
  ) => () => void;
  /** Checks the passkey login in the background, before a click on a passkey approval. */
  readonly probePasskey?: () => void;
  /** On the stack of a click: opens the passkey login popup when the check saw none, else null (`op.ts`). */
  readonly preparePasskey?: () => Promise<void> | null;
}

/** An answered Ask that names no answerer: the store lost the row of the answer. */
const SOMEONE = "an approver";

type Review = KernelAsk & {
  readonly oneUse?: boolean;
  readonly decision?: AskDecision;
  readonly newVersions?: boolean;
  readonly lasting?: boolean;
  readonly spots?: AskView["spots"];
  readonly review?: string;
  readonly effects?: readonly string[];
  readonly byYou?: boolean;
  readonly scopes?: Pick<Choice, "targetScope" | "opScope">;
  readonly grants?: Grants;
  readonly replaced?: boolean;
  readonly changed?: boolean;
  readonly endedByPause?: boolean;
  readonly newer?: AskId | null;
  readonly exists?: boolean;
  readonly ran?: keyof typeof ends | null;
  readonly why?: string | null;
  readonly run?: WaitingRun | null;
  readonly lan?: boolean;
  readonly site?: boolean;
  readonly job?: string;
  readonly pendingGrants?: AskView["pendingGrants"];
};
function stateOf(
  ask: Review,
  view: Pick<AskView, "card" | "requested" | "choices" | "chosenPlaceId">,
): AskState {
  const by = ask.answeredByName ?? SOMEONE;
  switch (ask.state) {
    case "pending":
      return { status: ask.state };
    case "expired":
      if (ask.changed === true)
        return {
          status: "outdated",
          by: ask.answeredBy === null ? null : by,
          newer: ask.newer ?? null,
          ...(ask.endedByPause ? { byPause: true as const } : {}),
          ...(ask.run && { run: ask.run }),
          ...(ask.why && { why: ask.why }),
        };
      if (ask.exists === true) return { status: "exists", ...(ask.run && { run: ask.run }) };
      return ask.replaced === true ? { status: "replaced", newer: ask.newer ?? null } : { status: ask.state };
    case "denied":
      return ask.answeredBy === null
        ? { status: "canceled" }
        : { status: "denied", by, byYou: ask.byYou === true };
    case "approved":
      return {
        status: "approved",
        by,
        byYou: ask.byYou === true,
        ...(ask.job && { job: ask.job }),
        ...(ask.run && { run: ask.run }),
        ...(ask.ran && { ran: [ends[ask.ran], ask.why].filter(Boolean).join(" ") }),
        choice: { ...defaultChoice(view), ...ask.scopes, duration: ask.chosenDuration ?? view.requested },
        wire: ask.grants
          ? { kind: "grants", grants: ask.grants }
          : { kind: ask.chosenDuration === "once" ? "none" : "unknown" },
      };
  }
}

/** The UI view of a kernel Ask. `askView` names the caller, card and Room, so this needs no `/api/state`. */
export function toAskView(ask: Review): AskView {
  if (
    (ask.effects != null &&
      (!Array.isArray(ask.effects) || !ask.effects.every((line) => typeof line === "string"))) ||
    (ask.decision != null &&
      !(
        Array.isArray(ask.decision.lines) &&
        ask.decision.lines.every((line) => typeof line?.text === "string")
      )) ||
    (ask.review != null && typeof ask.review !== "string") ||
    (ask.grants != null &&
      ![
        ask.grants.active,
        ask.grants.changed,
        ask.grants.details,
        ask.grants.remaining,
        ask.grants.wireIds,
      ].every((list) => Array.isArray(list) && list.every((item) => typeof item === "string")))
  )
    throw new Error("Invalid approval review");
  // The pending requirements are what an approval grants; the rest the caller already holds.
  const shown: readonly Requirement[] =
    ask.pending.length > 0 ? ask.pending.map((entry) => entry.requirement) : ask.requirements;
  if (shown.length === 0) throw new Error(`Ask ${ask.id} has no requirement`);
  const part = targetKey(shown[0]!) !== targetKey(ask.requirements[0] ?? shown[0]!);
  // A name shows like any other text of a request: no character in it can hide or turn the words around it.
  const card =
    ask.cardId === null ? null : { id: ask.cardId as CardId, name: visibleText(ask.cardName ?? ask.cardId) };
  const room =
    ask.roomId === null ? null : { id: ask.roomId as RoomId, name: visibleText(ask.roomName ?? ask.roomId) };
  const moves = movedBy(ask.op, ask.requirements);
  const choices = ask.choices?.map((each) => ({ ...each })) ?? null;
  const chosenPlaceId = ask.chosenPlaceId;
  const view = { card, requested: ask.requestedDuration, choices, chosenPlaceId };
  return {
    id: ask.id,
    ...(ask.oneUse && { oneUse: true }),
    ...(ask.newVersions === true && { newVersions: true }),
    ...(ask.lasting === true && { lasting: true }),
    decision: decisionOf(ask),
    ...(ask.review && { review: ask.review }),
    ...(ask.pendingGrants && { pendingGrants: ask.pendingGrants }),
    ...(ask.share && { share: ask.share }),
    caller: { id: ask.caller, name: visibleText(ask.callerName), verifier: ask.callerVerifier },
    ...(ask.app && { app: ask.app }),
    approver: visibleText(ask.approverName),
    approverId: ask.approver,
    card,
    ...(part && { part }),
    room,
    op: ask.op,
    ...(moves && { moves }),
    level: shown.map((need) => need.level).reduce(higherLevel),
    command: ask.text,
    ...(ask.spots && ask.spots.length > 0 && { spots: ask.spots }),
    intent: ask.intent,
    requested: view.requested,
    needsPasskey: ask.needsPasskey,
    ...(ask.cannotApprove && { cannotApprove: ask.cannotApprove }),
    expiresAt: ask.expiresAt,
    state: stateOf(ask, view),
    placeRunsOn: ask.placeRunsOn,
    ...(ask.lan === true && { lan: true }),
    ...(ask.site === true && { site: true }),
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

/** What kitshn says of a request that it does not have, or not for this viewer. */
let noSuch: string | null = null;
/** One Ask, or null when it does not exist for this viewer. */
async function readAsk(askId: AskId): Promise<KernelAsk | null> {
  try {
    return decodeAsk(await getJson(`/api/asks/${encodeURIComponent(askId)}`));
  } catch (error) {
    if (!(error instanceof KernelReadError && error.status === 404)) throw error;
    noSuch = error.message;
    return null;
  }
}

/** The pending Asks of this viewer as UI views. */
export const pendingAskViews = async (): Promise<readonly AskView[]> => (await readPending()).map(toAskView);

/** Whether combined approvals keep this request. Any that this browser does not see yet gets their page: it signs in. */
export async function keptAsRequest(askId: AskId): Promise<boolean> {
  if (!identityEnabled()) return false;
  try {
    const body = await getJson(`/api/asks/${encodeURIComponent(askId)}`);
    return isRecord(body) && body.request === true;
  } catch (error) {
    // The other page says what is wrong.
    return error instanceof KernelReadError && error.status === 404;
  }
}

export const httpSource: AskSource = {
  noSuch: () => noSuch,
  /** The pending queue, with `askId` in front when it is not pending (answered, expired, or the viewer's own). */
  async load(askId) {
    const [pending, one] = await Promise.all([readPending(), readAsk(askId)]);
    const queue = one === null || pending.some((ask) => ask.id === askId) ? pending : [one, ...pending];
    return queue.map(toAskView);
  },
  answer: (input, options) => callOp("ask.answer", input, { ...options, interactive: true }),
  revoke: (askId, passkey = false) =>
    callOp("ask.answer", { askId, answer: "revoke" }, { passkey, interactive: true }),
  probePasskey: () => void probePasskeySession(),
  preparePasskey: preparePasskeyOnClick,
  subscribe(onAsk, opened, shown) {
    const push = async (askId: AskId, answerable: boolean) => {
      // A new Ask joins the queue only when this viewer can answer it; the caller gets `ask.created` too.
      const ask = answerable ? (await readPending()).find((each) => each.id === askId) : await readAsk(askId);
      if (ask) onAsk(toAskView(ask));
    };
    const failed = (error: unknown) => {
      if (error instanceof KernelReadError && error.status === 401) loginExpired(false);
      console.warn("Could not re-read the Asks", error);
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
        .then(async (asks) => {
          loginWorks();
          asks.forEach((ask) => onAsk(toAskView(ask)));
          const pending = new Set(asks.map((ask) => ask.id));
          for (const askId of new Set([...(opened ? [opened] : []), ...(shown?.() ?? [])]))
            if (!pending.has(askId)) await push(askId, false);
        })
        .catch(failed)
        .finally(() => {
          reading = false;
          if (again) {
            again = false;
            reread();
          }
        });
    };
    // One read covers everything that a hidden tab, or a dropped socket, missed.
    const later = whenVisible(reread);
    let dropped = false;
    const connection = connectLive({
      url: liveUrl(window.location),
      onStatus(status) {
        if (status === "open" && dropped) later.run();
        dropped = status === "closed" || (dropped && status !== "open");
      },
      onMessage(message) {
        if (isRecord(message) && message.type === "graph.changed") {
          later.run();
          return;
        }
        if (!isRecord(message) || typeof message.askId !== "string") return;
        if (tabHidden()) return later.run();
        const askId = message.askId as AskId;
        const read =
          message.type === "ask.created"
            ? push(askId, true)
            : message.type === "ask.answered"
              ? push(askId, false)
              : null;
        read?.catch(failed);
      },
    });
    return () => {
      later.cancel();
      connection.close();
    };
  },
};
