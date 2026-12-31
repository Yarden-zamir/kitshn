// The Rooms store: the server snapshot, the changes of this tab under way (`actions`, pending-actions.ts), the
// optimistic view of the few ops that the map draws no pending state for (`useOptimistic`), the session Undo stack,
// and the live socket. Every map change reloads the snapshot, so the Worker stays the source of truth.
import {
  buildGraph,
  localConnection,
  isGraphGated,
  operationSet,
  type AskId,
  type Card,
  type CardId,
  type ChangeId,
  type Graph,
  type OpInput,
  type NextStep,
  type OpName,
  type OpResult,
  type PlaceLive,
  type RoomId,
  isRecord,
  type MemberId,
  type Room,
} from "@kitshn/core/client";
import {
  type RefObject,
  startTransition,
  useEffect,
  useEffectEvent,
  useMemo,
  useOptimistic,
  useRef,
  useState,
} from "react";
import { KernelReadError } from "../lib/kernel.ts";
import { machineConnected } from "../lib/machine-back.ts";
import { mapRequestWatcher } from "../lib/map-requests.ts";
import {
  isPasskeyRefusal,
  OpTransportError,
  PlanLimitError,
  type PluginOpName,
  type PluginOpResult,
  NO_REPLY,
} from "../lib/op.ts";
import { SAID_NO } from "../lib/page-questions.ts";
import { resultNotice, type UploadNotice } from "../lib/plugin-op.ts";
import type { LiveStatus } from "../lib/ws.ts";
import { applyCall, kernelCall } from "./apply.ts";
import { cardFace } from "./face.ts";
import { kernelGate, worstGate } from "./impact.ts";
import { emptiedFolders } from "./model.ts";
import {
  actionShown,
  flightsOf,
  isPreviewed,
  stepsOf,
  type FlightSlot,
  type PendingAction,
  type PendingStep,
} from "./pending-actions.ts";
import {
  withCardHealth,
  withCardIssues,
  withPlaceStatus,
  type Call,
  type LiveEvent,
  type RoomsSnapshot,
  type ReviewedWire,
  type RoomsSource,
} from "./source.ts";
import { holdPage, holdWhile, loginExpired, loginWorks, reloadView } from "../lib/reload.ts";
import { onVisibility, tabHidden, whenVisible, type VisibleWork } from "../lib/visible.ts";
import { REQUEST_CLOSED, waitingChanges } from "../lib/waiting.ts";

/** The start of the notice of a failed reload, which offers a retry. */
export const RELOAD_FAILED = "Could not reload the map";
/** The reload prompt says why no read works, and the page comes anew. */
const willReload = () => reloadView().reason === "rules";

export type Load =
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  /** The last map stays on the screen, with every draft in its panels. `auth` marks an expired Access session: only a top-level navigation signs the viewer in again. */
  | { readonly status: "failed"; readonly message: string; readonly auth: boolean }
  /** kitshn does not know the viewer any more: their last share ended, or somebody deleted them. */
  | { readonly status: "nothing" };

/** What the map says when its read answers 401. */
export const MAP_SESSION_EXPIRED = "Your session expired. Sign in again to continue.";

/** A read or op that Access refused because the session expired. */
export const isSessionExpired = (error: unknown): boolean =>
  (error instanceof KernelReadError || error instanceof OpTransportError) && error.status === 401;

/**
 * Merges a reloaded snapshot with live `place.status` events that arrived after the load began, or keeps the
 * accumulated live map when an older Worker omits `liveMachines` from `/api/state`. Switching viewers resets live
 * machine state so nothing leaks across accounts.
 */
const mergeLive =
  (
    next: RoomsSnapshot,
    startedLiveSeq: number,
    liveEvents: ReadonlyMap<string, { readonly seq: number; readonly status: PlaceLive | null }>,
  ) =>
  (current: RoomsSnapshot | null): RoomsSnapshot => {
    if (next.liveMachines === undefined) {
      return current?.liveMachines === undefined || current.viewer !== next.viewer
        ? next
        : { ...next, liveMachines: current.liveMachines };
    }
    if (current !== null && current.viewer !== next.viewer) return next;
    let merged: Record<string, PlaceLive> | null = null;
    for (const [placeId, entry] of liveEvents) {
      if (entry.seq <= startedLiveSeq) continue;
      merged ??= { ...next.liveMachines };
      if (entry.status === null) delete merged[placeId];
      else merged[placeId] = entry.status;
    }
    return merged === null ? next : { ...next, liveMachines: merged };
  };

const changeIdOf = (data: unknown): ChangeId | null =>
  isRecord(data) && typeof data.changeId === "string" && data.changeId !== "0"
    ? (data.changeId as ChangeId)
    : null;

/**
 * The id that the optimistic view gives to a room or Wire that a call creates. Pure, so React may replay it. The batch
 * number and index keep overlapping batches and multiple creates in one batch apart.
 */
const optimisticId = (call: Call, batch: number, index: number) =>
  `optimistic-${call.name}-${batch}-${index}`;

/** A call of a batch with its stable batch number and index, for `optimisticId`. */
interface Pending {
  readonly call: Call;
  readonly batch: number;
  readonly index: number;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A call that never reached the Worker answers as a failed op, so every caller handles it like a refusal. */
const unreached = (error: unknown): OpResult<OpName> =>
  error instanceof OpTransportError && error.status === 401
    ? { ok: false, error: { code: "refused", message: error.message } }
    : {
        ok: false,
        error: {
          code: "internal",
          // Without an answer, nobody knows whether it got there.
          message:
            message(error) === NO_REPLY ? NO_REPLY : `The change did not reach kitshn: ${message(error)}`,
        },
      };

export type { Flight, FlightSlot, PendingAction, PendingStep } from "./pending-actions.ts";

/** What a batch sends besides its calls. */
export interface BatchOptions {
  readonly sharing?: { readonly reviewedWire?: ReviewedWire; readonly requestId: string };
  /** The caller shows a failure or an Ask itself, next to its buttons, so no notice repeats it on top of them. */
  readonly quiet?: boolean;
  /** The Why of the Ask that a call of the batch may make (`CallOpOptions.intent`). */
  readonly intent?: string | undefined;
  /** The view through which somebody does this (`CallOpOptions.view`). */
  readonly view?: MemberId | undefined;
  /** The rule preview already knows the batch needs a passkey: send every call through the passkey app (K-1723). */
  readonly passkey?: boolean | undefined;
  /**
   * The batch starts on the stack of a click or a drop, before any `await`: when it needs a passkey and the page knows
   * that the passkey login is missing, the login popup opens at once (`preparePasskeyOnClick`), so one gesture logs in
   * and acts. Never set it on a batch that runs after an `await`: the browser blocks that popup.
   */
  readonly click?: boolean | undefined;
  /** The dropped slot of each moving card, for its flight. */
  readonly slots?: ReadonlyMap<CardId, FlightSlot> | undefined;
  readonly folderSlot?: FlightSlot | undefined;
  /**
   * The flow (`trackAction`) that this batch belongs to: the flow draws the pending state, so the batch adds none.
   * `onEnd` hears whether the reload after the batch was stale, with the load number that it waits past.
   */
  readonly within?: { readonly id: number; readonly onEnd: (staleSince: number | null) => void } | undefined;
  /**
   * Runs in the same render as the reloaded snapshot, such as saving the dropped slot, so a landed card shows in its
   * place at once and never jumps from a default slot.
   */
  readonly onCommit?: ((results: readonly OpResult<OpName>[]) => void) | undefined;
}

/**
 * Sends `calls` in order, retrying once through the passkey Access app (K-1723) when a call asks for one. `login`: the
 * passkey login that the click opened; the first call waits for it, and a cancelled or blocked login ends the batch
 * like a refusal.
 */
async function sendCalls(
  source: RoomsSource,
  calls: readonly Call[],
  { intent, passkey = false, click, sharing, view }: BatchOptions,
  login: Promise<void> | null,
  /** The batch retries through the passkey app from here on. */
  onPasskey: () => void,
): Promise<OpResult<OpName>[]> {
  if (login !== null) {
    try {
      await login;
    } catch (error) {
      // A blocked gesture popup (for instance a drag's pointerup on iOS Safari) falls through to the normal send so
      // the in-page passkey prompt takes over instead of failing the drop.
      if (!(error instanceof OpTransportError && error.popupBlocked)) return [unreached(error)];
    }
  }
  const send = (call: Call, passkey: boolean): Promise<OpResult<OpName>> => {
    const options = {
      ...sharing,
      ...(click === false && { interactive: false }),
      ...(passkey && { passkey: true }),
      ...(intent && { intent }),
      ...(view !== undefined && { view }),
    };
    const response =
      Object.keys(options).length === 0
        ? source.call(call.name, call.input as never)
        : source.call(call.name, call.input as never, options);
    return response.catch((error: unknown) => {
      if (
        (!sharing && call.name !== "organize.createRoomAndMove") ||
        (error instanceof OpTransportError && error.status === 401)
      )
        return unreached(error);
      // A lost reply can follow a commit. Only an explicit Ask or passkey response permits another send.
      return {
        ok: false,
        error: {
          code: "internal",
          message: "The change is unconfirmed. Check Activity before you try again.",
        },
      } as const;
    });
  };
  const results: OpResult<OpName>[] = [];
  let usePasskey = passkey;
  for (const call of calls) {
    // `Call` keeps `name` and `input` in step, but TypeScript cannot follow that into the generic.
    let result = await send(call, usePasskey);
    if (click !== false && !usePasskey && isPasskeyRefusal(result)) {
      // Retry once through the passkey Access app (K-1723) and reuse it for the rest of the batch.
      usePasskey = true;
      onPasskey();
      result = await send(call, true);
    }
    results.push(result);
    if (!result.ok) break;
  }
  return results;
}

/**
 * What an `ask.read` says about a command that waits. `retryExact` permits another send. After `done` the same call only
 * answers what its approval made.
 */
function nextOf(result: OpResult<"ask.read">): "wait" | "send" | "closed" {
  // Any other failure says nothing about the Ask.
  if (!result.ok) return "error" in result && result.error.code === "not-found" ? "closed" : "wait";
  const { state, nextAction: next } = result.data;
  if (next?.kind === "retryExact" || next?.kind === "done") return "send";
  return state === "pending" || (next?.kind === "verify" && next.reason === "paused") ? "wait" : "closed";
}

/** A message about a change that is done, with the changes that the Undo button beside it takes back. */
export interface UndoNotice {
  readonly message: string;
  readonly undo: readonly ChangeId[];
}

/** A view may not do what it was asked. The message leads whoever may change that to the shares of the view. */
export interface ViewNotice {
  readonly message: string;
  readonly view: MemberId;
  /** The words of its button. */
  readonly change: string;
}

/** A refusal that says what has to happen first. The message has the button for it, whoever sent the call. */
export interface StepNotice {
  readonly needs: NextStep;
}
const noticeOf = (result: PluginOpResult): string | StepNotice | null =>
  !result.ok && "error" in result && result.error.needs
    ? { needs: result.error.needs }
    : resultNotice(result);

/** `message` with the Undo of all that `results` changed. */
export const undoable = (message: string, results: readonly OpResult<OpName>[]): UndoNotice => ({
  message,
  undo: results.flatMap((result) => (result.ok ? (changeIdOf(result.data) ?? []) : [])),
});

/** What takes a tile to another Room. */
const CHANGES_ROOM = operationSet(
  "card.move",
  "room.move",
  "room.turn_into_room",
  "organize.createRoomAndMove",
  "change.undo",
);

/** The session Undo stack after `call` answered `result`. */
function undoAfter(
  stack: readonly ChangeId[],
  call: Call | undefined,
  result: OpResult<OpName>,
): readonly ChangeId[] {
  if (!result.ok || call === undefined) return stack;
  // An Undo from History can undo an older change than the last one of this tab.
  if (call.name === "change.undo") {
    const undone = call.input.changeId;
    return stack.filter((changeId) => changeId !== undone);
  }
  const changeId = changeIdOf(result.data);
  return changeId === null || stack.includes(changeId) ? stack : [...stack, changeId];
}

/** Sends the places of tiles that wait on a page (`useSyncedLayout`). undefined: none waits. */
export type PlacesFirst = RefObject<(() => Promise<void> | undefined) | null>;

/** `placesFirst`: runs before a tile changes its Room. */
export function useRooms(
  source: RoomsSource,
  onEvent: (event: LiveEvent) => void,
  placesFirst?: PlacesFirst,
) {
  const [snapshot, rawSetSnapshot] = useState<RoomsSnapshot | null>(null);
  const [load, rawSetLoad] = useState<Load>({ status: "loading" });
  const [undo, rawSetUndo] = useState<readonly ChangeId[]>([]);
  const [notice, rawSetNotice] = useState<
    string | UploadNotice | UndoNotice | StepNotice | ViewNotice | null
  >(null);
  const [live, rawSetLive] = useState<LiveStatus>("connecting");
  /**
   * Whether the hook is still mounted. A batch (`runBatch`), a load (`refresh`) or a socket event (`handle`) that
   * settles after an unmount must not touch React state: once a test file ends, its DOM environment is gone, and a
   * state update then throws `ReferenceError: window is not defined` from React's `resolveUpdatePriority`. The ref
   * starts `true` so updates before the mount effect still land.
   */
  const mounted = useRef(true);
  const setSnapshot: typeof rawSetSnapshot = (value) => {
    if (mounted.current) rawSetSnapshot(value);
  };
  const setLoad: typeof rawSetLoad = (value) => {
    if (mounted.current) rawSetLoad(value);
  };
  const setUndo: typeof rawSetUndo = (value) => {
    if (mounted.current) rawSetUndo(value);
  };
  /** Whoever said no knows it. So nothing shows, and what stood there before goes too. */
  const setNotice: typeof rawSetNotice = (value) => {
    if (mounted.current) rawSetNotice(typeof value === "string" && value.includes(SAID_NO) ? null : value);
  };
  const setLive: typeof rawSetLive = (value) => {
    if (mounted.current) rawSetLive(value);
  };
  const [view, addOptimistic] = useOptimistic(
    snapshot,
    (current: RoomsSnapshot | null, { call, batch, index }: Pending) => {
      if (current === null) return null;
      // A move, create, delete, rename or access change stays as it is until the Worker answers: `actions` draws it
      // as pending meanwhile, so a change that waits for a passkey or a slow answer never looks done before it is.
      if (isPreviewed(call, current.graph)) return current;
      return applyCall(current, call, optimisticId(call, batch, index));
    },
  );
  /** The changes under way, which the map draws as pending. Each one clears independently when it ends. */
  const [actions, rawSetActions] = useState<readonly PendingAction[]>([]);
  const setActions: typeof rawSetActions = (value) => {
    if (mounted.current) rawSetActions(value);
  };
  /** The card moves of `actions`, which the map draws as pending moves. */
  const flights = useMemo(() => flightsOf(actions), [actions]);
  /** The last full snapshot that loaded, and its load sequence number. */
  const latestSnapshot = useRef<RoomsSnapshot | null>(null);
  const latestLoadSeq = useRef(0);
  /** Ends the landed actions that `next` shows, or that landed before load `seq` started. */
  const pruneLanded = (next: RoomsSnapshot, seq: number) => {
    latestSnapshot.current = next;
    latestLoadSeq.current = seq;
    const done = (action: PendingAction) =>
      action.landed === true &&
      (actionShown(next.graph, action) ||
        (action.landedAfterLoad !== undefined && seq > action.landedAfterLoad));
    setActions((current) => (current.some(done) ? current.filter((action) => !done(action)) : current));
  };
  /** Marks the action `id` as waiting for the viewer's passkey. */
  const markPasskey = (id: number) =>
    setActions((current) =>
      current.map((action) => (action.id === id && !action.passkey ? { ...action, passkey: true } : action)),
    );
  /**
   * Whether the one rule already says that `calls` need the viewer's passkey (K-1723), on the last snapshot. The
   * batch then goes through the passkey app from its first call, so it never shows `Moving…` first.
   */
  const needsPasskey = (calls: readonly Call[]): boolean => {
    const current = latestSnapshot.current;
    if (current === null) return false;
    let graph: Graph;
    try {
      graph = buildGraph(current.graph);
    } catch {
      // A map that does not build shows the load error instead; the Worker still asks for the passkey (`sendCalls`).
      return false;
    }
    const now = Date.now();
    const options = { complete: current.admin, pauseMode: current.pauseMode };
    // An Ask answer or an Undo is gated by its record, which the map does not hold: the Worker says if it needs one.
    // A missing card, Wire or Room (deleted in another tab before this click ran) falls back to the Worker too.
    const gates = calls.flatMap((call) => {
      if (!isGraphGated(call.name)) return [];
      try {
        return [kernelGate(graph, current.viewer, kernelCall(call), now, options)];
      } catch {
        return [];
      }
    });
    return worstGate(gates).kind === "passkey";
  };

  /** The runs under way. A live event that lands meanwhile waits: the last run to end reloads once. */
  const running = useRef(0);
  const missed = useRef(false);
  /** The number of the last batch that started, so simultaneous batches get distinct optimistic IDs. */
  const batchSeq = useRef(0);
  /** The number of the last snapshot load that started. A load that ends after a newer one started is stale. */
  const loadSeq = useRef(0);
  /** How many loads are under way. */
  const loading = useRef(0);
  /** Monotonic sequence of live `place.status` events so a mid-load event is not clobbered by `/api/state`. */
  const liveSeq = useRef(0);
  const liveEvents = useRef(new Map<string, { readonly seq: number; readonly status: PlaceLive | null }>());
  const latestLoad = useRef<ReturnType<typeof loadLatest> | null>(null);
  /**
   * Change ids from this tab's `runBatch`, keyed by lifecycle so a matching `graph.changed` socket echo skips a
   * second load when the post-batch load succeeds, while still triggering a retry if a consumed echo's load fails.
   */
  const seenChanges = useRef(new Map<string, "loading" | "swallowed" | "loaded">());

  const rememberChange = (changeId: string, state: "loading" | "loaded") => {
    const seen = seenChanges.current;
    seen.set(changeId, state);
    if (seen.size > 64) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  };

  /**
   * Nothing is shared with the viewer any more, so the map goes. The socket goes on trying, and its first message after
   * a new share loads the map again.
   */
  const lostAccess = (error: unknown) => {
    if (!(error instanceof KernelReadError) || !error.noMember) return false;
    latestSnapshot.current = null;
    if (mounted.current) {
      setSnapshot(null);
      setNotice(null);
      setLoad({ status: "nothing" });
    }
    return true;
  };

  /** Loads the snapshot. Marks stale when a newer load started meanwhile, so neither answer nor error overwrites it. */
  const loadLatest = async (): Promise<
    | {
        readonly status: "ok";
        readonly snapshot: RoomsSnapshot;
        readonly seq: number;
        readonly startedLiveSeq: number;
      }
    | { readonly status: "stale" }
    | { readonly status: "error"; readonly error: unknown }
  > => {
    loadSeq.current += 1;
    loading.current += 1;
    const seq = loadSeq.current;
    const startedLiveSeq = liveSeq.current;
    let next: RoomsSnapshot;
    try {
      // No `finally` block: the React Compiler skips the whole hook then.
      next = await source.load().finally(() => {
        loading.current -= 1;
      });
    } catch (error) {
      return seq === loadSeq.current ? { status: "error", error } : { status: "stale" };
    }
    return seq === loadSeq.current
      ? { status: "ok", snapshot: next, seq, startedLiveSeq }
      : { status: "stale" };
  };

  const startLoad = () => (latestLoad.current = loadLatest());
  /** Waits for the load that no other one overtakes. Whether it shows the map. */
  const newestLoad = async () => {
    let result = await latestLoad.current;
    while (result?.status === "stale") result = await latestLoad.current;
    return result?.status === "ok";
  };
  const refresh = async (initial = false) => {
    let result = await startLoad();
    while (!initial && result.status === "stale" && latestLoad.current) result = await latestLoad.current;
    if (result.status === "stale") return;
    if (result.status === "error") {
      const { error } = result;
      if (error instanceof PlanLimitError || lostAccess(error)) return;
      const auth = isSessionExpired(error);
      const blank = latestSnapshot.current === null;
      const told = willReload();
      if (!initial) {
        if (error instanceof KernelReadError && error.status === 401) return "login" as const;
        if (!told) setNotice("Could not refresh the agent status. Try again when the map reconnects.");
        return;
      }
      if (auth && mounted.current) loginExpired(blank);
      setLoad({ status: "failed", message: auth ? MAP_SESSION_EXPIRED : message(error), auth });
      if (!blank && !auth && !told) setNotice(`${RELOAD_FAILED}: ${message(error)}`);
      return;
    }
    loginWorks();
    startTransition(() => {
      setSnapshot(mergeLive(result.snapshot, result.startedLiveSeq, liveEvents.current));
      pruneLanded(result.snapshot, result.seq);
      setLoad({ status: "ready" });
    });
    return result.snapshot;
  };
  const reload = async () => {
    await refresh(true);
  };
  // An approval allows one retry of this exact command, including its request id.
  const [waiting] = useState(() => waitingChanges<{ readonly call: Call; readonly options: BatchOptions }>());
  /** Ends the wait of the command for `askId`, and sends it when `approved`. False: it does not wait. */
  const endWaiting = (askId: string, approved = false) =>
    waiting.end(
      askId,
      approved ? ({ call, options }) => runBatch([call], { ...options, click: false }) : undefined,
    );
  /** Counts the answers that a command may have missed while its own request was under way. */
  const answers = useRef(0);
  /** Reads how each waiting request stands. The live event of an answer never comes again once the tab missed it. */
  const checkWaiting = () => {
    answers.current += 1;
    for (const [askId] of waiting.entries())
      source.call("ask.read", { askId: askId as AskId }).then(
        (result) => {
          const next = nextOf(result);
          if (next !== "wait" && endWaiting(askId, next === "send") && next === "closed")
            setNotice(REQUEST_CLOSED);
        },
        // The next return asks again.
        () => {},
      );
  };
  /** Reads the state again for a change that this tab only heard of. A hidden tab reads once, when it is visible. */
  const reread = useRef<VisibleWork | null>(null);
  /** For a view that this map does not fit. A load that is under way answers it too. Whether a new map comes. */
  const nextMap = async () => {
    if (loading.current === 0) {
      const before = loadSeq.current;
      reread.current?.run();
      // Not in the middle of a run, which loads the map at its end.
      if (loadSeq.current === before) return false;
    }
    return newestLoad();
  };
  /**
   * Runs ops in order, with the optimistic result of all of them at once, and stops at the first refusal. The
   * snapshot reloads once at the end, so a batch never draws a half-done state. Resolves with one result per op that
   * ran: fewer than `calls` after a refusal. A call that does not reach the Worker ends the batch with a failed result
   * (`unreached`), so `void store.run(...)` leaks no rejection. Only a bug rejects.
   */
  const runBatch = (
    calls: readonly Call[],
    options: BatchOptions = {},
  ): Promise<readonly OpResult<OpName>[]> =>
    new Promise((resolve, reject) => {
      if (calls.length === 0) {
        resolve([]);
        return;
      }
      const graphNow = latestSnapshot.current?.graph ?? null;
      const passkey = options.passkey ?? needsPasskey(calls);
      // Still on the stack of the click: a popup opened after the first `await` below would be blocked.
      const login = passkey && options.click === true ? (source.asks.preparePasskey?.() ?? null) : null;
      running.current += 1;
      const release = holdPage();
      const batch = (batchSeq.current += 1);
      const { within } = options;
      // A batch of a flow draws nothing of its own: the flow shows the whole change from its start.
      const steps = within === undefined ? stepsOf(calls, graphNow, options.slots, options.folderSlot) : [];
      const owner = within?.id ?? batch;
      if (steps.length > 0) setActions((current) => [...current, { id: batch, steps, passkey, created: [] }]);
      else if (passkey && within !== undefined) markPasskey(within.id);
      /**
       * Ends the action of the batch. `landed`: the calls that landed keep drawing until a snapshot shows them or a
       * load started after `landedAfterLoad` arrives; one that the latest snapshot already shows ends now.
       */
      const endAction = (landed: readonly Call[] = [], landedAfterLoad?: number) => {
        if (steps.length === 0) return;
        const kept = stepsOf(landed, graphNow, options.slots, options.folderSlot);
        setActions((current) =>
          current.flatMap((action) =>
            action.id !== batch
              ? [action]
              : kept.length > 0 &&
                  !actionShown(latestSnapshot.current?.graph ?? null, { steps: kept }) &&
                  (landedAfterLoad === undefined || latestLoadSeq.current <= landedAfterLoad)
                ? [{ ...action, steps: kept, landed: true, landedAfterLoad }]
                : [],
          ),
        );
      };
      const hasOptimistic = calls.some((call) => !isPreviewed(call, graphNow));
      const runWork = async () => {
        const finish = () => {
          running.current -= 1;
          if (running.current === 0 && missed.current) {
            missed.current = false;
            reread.current?.run();
          }
          release();
        };
        const execute = async () => {
          if (hasOptimistic) {
            calls.forEach((call, index) => {
              addOptimistic({ call, batch, index });
            });
          }
          const answered = answers.current;
          const placing = calls.some(({ name }) => CHANGES_ROOM.has(name)) && placesFirst?.current?.();
          if (placing) await placing;
          const results = await sendCalls(source, calls, { ...options, passkey }, login, () =>
            markPasskey(owner),
          );
          const first = calls[0];
          const answer = results[0];
          if (first?.name === "organize.createRoomAndMove" && answer && !answer.ok && "askId" in answer) {
            waiting.add(answer.askId, { call: first, options });
            if (answers.current !== answered) checkWaiting();
          }
          const batchChangeIds: string[] = [];
          for (const result of results) {
            if (!result.ok) continue;
            const id = changeIdOf(result.data);
            if (id !== null) batchChangeIds.push(id);
          }
          for (const id of batchChangeIds) rememberChange(id, "loading");
          // The live events that this run missed are in this load too. Another run under way leaves them to the
          // last run, which loads after its own ops.
          const last = running.current === 1;
          // Staging stores bytes only. The later card.set_data changes the map.
          const stale =
            results.some(
              (result, index) =>
                result.ok && calls[index]?.name !== "card.stage_icon" && calls[index]?.name !== "ask.read",
            ) ||
            (last && missed.current);
          if (last) missed.current = false;
          const landedSeq = loadSeq.current;
          const loaded = stale ? await startLoad() : ({ status: "stale" } as const);
          if (loaded.status === "error") {
            for (const id of batchChangeIds) {
              if (seenChanges.current.get(id) === "swallowed") missed.current = true;
              seenChanges.current.delete(id);
            }
          } else {
            for (const id of batchChangeIds) {
              if (seenChanges.current.get(id) === "swallowed") seenChanges.current.delete(id);
              else rememberChange(id, "loaded");
            }
          }
          const reloaded =
            loaded.status === "error" && (lostAccess(loaded.error) || willReload())
              ? { next: null, seq: null, startedLiveSeq: 0, failure: null }
              : loaded.status === "ok"
                ? {
                    next: loaded.snapshot,
                    seq: loaded.seq,
                    startedLiveSeq: loaded.startedLiveSeq,
                    failure: null,
                  }
                : loaded.status === "error"
                  ? {
                      next: null,
                      seq: null,
                      startedLiveSeq: 0,
                      failure: `${RELOAD_FAILED}: ${message(loaded.error)}`,
                    }
                  : { next: null, seq: null, startedLiveSeq: 0, failure: null };
          const commit = () => {
            // The snapshot and the end of the action land in one render, so a moved card replaces its ghost in place.
            if (reloaded.next !== null && reloaded.seq !== null) {
              setSnapshot(mergeLive(reloaded.next, reloaded.startedLiveSeq, liveEvents.current));
              pruneLanded(reloaded.next, reloaded.seq);
            }
            const staleLoad = reloaded.next === null && reloaded.failure === null;
            endAction(staleLoad ? calls.filter((_, index) => results[index]?.ok === true) : [], landedSeq);
            within?.onEnd(staleLoad && results.some((result) => result.ok) ? landedSeq : null);
            if (reloaded.next !== null && mounted.current) options.onCommit?.(results);
            // Another load started meanwhile, and its answer is the one that shows the change.
            if (staleLoad && stale)
              void newestLoad().then((shown) => {
                if (shown && mounted.current) startTransition(() => options.onCommit?.(results));
              });
            const lastResult = results.at(-1);
            // The page that follows a request says whom it waits for, and stops saying so with the wait.
            const followed =
              lastResult && "identityRequest" in lastResult && mapRequestWatcher() !== undefined;
            if (reloaded.failure !== null || !followed)
              setNotice(
                reloaded.failure ?? (options.quiet || lastResult === undefined ? null : noticeOf(lastResult)),
              );
            setUndo((stack) =>
              results.reduce((done, result, index) => undoAfter(done, calls[index], result), stack),
            );
          };
          if (hasOptimistic) startTransition(commit);
          else commit();
          return results;
        };
        try {
          const results = await execute();
          finish();
          resolve(results);
        } catch (error) {
          endAction();
          within?.onEnd(null);
          finish();
          // Only a bug lands here: the Worker calls above catch their own failures.
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };
      if (hasOptimistic) startTransition(runWork);
      else void runWork();
    });

  const handle = useEffectEvent((event: LiveEvent) => {
    if (event.type === "ask.used") endWaiting(event.askId);
    if (event.type === "ask.answered" && !endWaiting(event.askId, event.state === "approved"))
      answers.current += 1;
    // Live badge updates need no state reload.
    if (event.type === "card.health") {
      setSnapshot((current) =>
        current === null ? null : withCardHealth(current, event.cardId, event.health),
      );
      onEvent(event);
      return;
    }
    if (event.type === "card.issue") {
      setSnapshot((current) =>
        current === null ? null : withCardIssues(current, event.cardId, event.issues),
      );
      onEvent(event);
      return;
    }
    if (event.type === "place.connection") {
      if (event.connection.agent === "connected") machineConnected(event.placeId);
      setSnapshot((current) => {
        if (
          !current ||
          (event.connection.generation !== null &&
            current.connections?.[event.placeId]?.generation !== event.connection.generation)
        )
          return current;
        return {
          ...current,
          connections: { ...current.connections, [event.placeId]: localConnection(event.connection) },
        };
      });
      return;
    }
    if (event.type === "place.status") {
      liveSeq.current += 1;
      liveEvents.current.set(event.placeId, { seq: liveSeq.current, status: event.status });
      setSnapshot((current) =>
        current === null ? null : withPlaceStatus(current, event.placeId, event.status),
      );
      onEvent(event);
      return;
    }
    if (event.type === "graph.changed" && event.changeId !== null) {
      const state = seenChanges.current.get(event.changeId);
      if (state === "loaded") {
        seenChanges.current.delete(event.changeId);
        onEvent(event);
        return;
      }
      if (state === "loading") {
        seenChanges.current.set(event.changeId, "swallowed");
        onEvent(event);
        return;
      }
    }
    if (
      event.type === "graph.changed" ||
      event.type === "recipe.changed" ||
      event.type === "card.alerts" ||
      event.type === "layout.changed"
    ) {
      reread.current?.run();
    }
    onEvent(event);
  });

  const onReturn = useEffectEvent(checkWaiting);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    seenChanges.current.clear();
    const again = whenVisible(() => {
      // A reload in the middle of a run would draw a half-done state between two optimistic ones.
      if (running.current > 0) missed.current = true;
      else void reload();
    });
    reread.current = again;
    liveEvents.current.clear();
    liveSeq.current = 0;
    void reload();
    let dropped = false;
    const unsubscribe = source.subscribe(handle, (status) => {
      setLive(status);
      if (status === "closed") dropped = true;
      if (status === "open" && dropped) {
        dropped = false;
        // Any event can be missing, so everything is due once, as after a change that nobody named.
        handle({ type: "graph.changed", changeId: null });
        // Also in a hidden tab: somebody approved this and waits for it.
        onReturn();
      }
    });
    const stopVisible = onVisibility(() => {
      // /stop runs without the kernel. Queue one check on return, shared with any socket changes.
      if (tabHidden()) again.run();
      else onReturn();
    });
    return () => {
      again.cancel();
      stopVisible();
      unsubscribe();
      waiting.clear();
    };
    // `reload` reads only `source`, so the effect depends on `source` alone.
  }, [source]);

  /** Runs one op with an instant optimistic result. Resolves with the Worker's answer. */
  const runCall = async (call: Call, options: BatchOptions = {}): Promise<OpResult<OpName>> => {
    const [result] = await runBatch([call], options);
    if (result === undefined) throw new Error(`runCall: no result for ${call.name}`);
    return result;
  };
  /** `runCall` with the output typed by op name. */
  const run = <K extends OpName>(name: K, input: OpInput<K>, options?: BatchOptions) =>
    runCall({ name, input } as Call, options) as Promise<OpResult<K>>;

  /**
   * Any operation of kitshn, for a view. The map follows by its events, so nothing shows before the answer. `pressed`:
   * somebody just did something. Without that, kitshn asks nobody for it, and the view alone hears why it did not run.
   */
  const operate = async (name: PluginOpName, input: unknown, view: MemberId, pressed: boolean) => {
    const placing = CHANGES_ROOM.has(name) && placesFirst?.current?.();
    if (placing) await placing;
    const sent = source.operate?.(name, input, null, { view, interactive: pressed });
    const result = await holdWhile(
      (sent ?? Promise.reject(new Error("Nothing runs it here."))).catch(unreached),
    );
    const followed = "identityRequest" in result && mapRequestWatcher() !== undefined;
    if (pressed && !result.ok && !followed) setNotice(noticeOf(result));
    if (result.ok) setUndo((stack) => undoAfter(stack, { name, input } as Call, result as OpResult<OpName>));
    return result;
  };

  const undoLast = () => {
    const changeId = undo.at(-1);
    if (changeId !== undefined) void run("change.undo", { changeId });
  };

  /** Takes back the changes of one message, such as the moves of several cards, and says what stays. */
  const undoChanges = async (changes: readonly ChangeId[]) => {
    // The newest first. A change that somebody took back meanwhile needs nothing.
    const held = changes.filter((changeId) => undo.includes(changeId)).toReversed();
    if (held.length === 0) return setNotice("That is taken back already.");
    const results = await runBatch(
      held.map((changeId) => ({ name: "change.undo", input: { changeId } })),
      { click: true },
    );
    const back = results.filter((result) => result.ok).length;
    // A batch stops at the first refusal, and its own message says why. Alone, that says it all.
    const last = results.at(-1);
    if (back === held.length || held.length === 1 || last === undefined) return;
    const why = resultNotice(last);
    setNotice({
      message: `Took back ${back} of ${held.length} changes. The rest stays${why === null ? "." : `: ${why}`}`,
      undo: held.slice(back).toReversed(),
    });
  };

  /**
   * Runs a change of several batches as one pending action, such as a grant on several cards: the map
   * draws `steps` from the start to the end, with no gap between the batches. `work` sends its ops through the store
   * that it gets, whose batches add no pending state of their own. A Room that a batch makes joins `created` in the
   * render that shows it, so the map marks the real Room in place of its ghost.
   */
  const trackAction = async <T>(
    steps: readonly PendingStep[],
    work: (tracked: RoomsStore) => Promise<T>,
    options?: { readonly passkey?: boolean },
  ): Promise<T> => {
    const id = (batchSeq.current += 1);
    const passkey = options?.passkey === true;
    setActions((current) => [...current, { id, steps, passkey, created: [] }]);
    /** The load that a landed batch waits past, when its own reload was stale; null when the map shows it. */
    let staleSince: number | null = null;
    let landed = false;
    const addCreated = (calls: readonly Call[], results: readonly OpResult<OpName>[]) => {
      const made = calls.flatMap((call, index) => {
        const result = results[index];
        const data: unknown = result?.ok === true ? result.data : null;
        return call.name === "room.create" && isRecord(data) && typeof data.roomId === "string"
          ? [data.roomId as RoomId]
          : [];
      });
      if (made.length > 0)
        setActions((current) =>
          current.map((action) =>
            action.id === id ? { ...action, created: [...new Set([...action.created, ...made])] } : action,
          ),
        );
    };
    const trackedBatch = async (calls: readonly Call[], options: BatchOptions = {}) => {
      const results = await runBatch(calls, {
        ...options,
        within: {
          id,
          onEnd: (stale) => {
            staleSince = stale;
          },
        },
        onCommit: (done) => {
          addCreated(calls, done);
          options.onCommit?.(done);
        },
      });
      if (results.some((result) => result.ok)) landed = true;
      addCreated(calls, results);
      return results;
    };
    const tracked: RoomsStore = {
      setNotice,
      runBatch: trackedBatch,
      // A flow inside a flow is part of it: the outer action already draws it.
      trackAction: (_steps, inner) => inner(tracked),
      run: async <K extends OpName>(name: K, input: OpInput<K>, options?: BatchOptions) => {
        const [result] = await trackedBatch([{ name, input } as Call], options);
        if (result === undefined) throw new Error(`trackAction: no result for ${name}`);
        return result as OpResult<K>;
      },
    };
    /** Ends the action: at once, or once a load shows what landed when the last reload of the flow was stale. */
    const end = () => {
      const waitPast = landed ? staleSince : null;
      setActions((current) =>
        current.flatMap((action) =>
          action.id !== id
            ? [action]
            : waitPast !== null && latestLoadSeq.current <= waitPast
              ? [{ ...action, landed: true, landedAfterLoad: waitPast }]
              : [],
        ),
      );
    };
    let result: T;
    try {
      result = await holdWhile(work(tracked));
    } catch (error) {
      end();
      throw error;
    }
    end();
    return result;
  };

  return {
    snapshot: view,
    access: source.access,
    actions,
    flights,
    trackAction,
    load,
    live,
    refresh,
    nextMap,
    reload,
    run,
    runCall,
    runBatch,
    operate,
    undo: undoLast,
    undoChanges,
    canUndo: undo.length > 0,
    notice,
    setNotice,
    /** The site metadata cache of the source, for the tiles and the card panel. */
    siteMeta: source.siteMeta,
  };
}

/** What a move sends besides its cards. `onLanded`: runs in the render that shows the landed moves. */
export interface MoveOptions extends Omit<BatchOptions, "onCommit"> {
  /** Folders that stay when they are empty, because the view that moves their cards may not delete them. */
  readonly keeps?: ((folder: Room) => boolean) | undefined;
  readonly onLanded?: (() => void) | undefined;
}

/** Runs a change of several batches as one pending action (`useRooms().trackAction`). */
export type TrackAction = <T>(
  steps: readonly PendingStep[],
  work: (tracked: RoomsStore) => Promise<T>,
  options?: { readonly passkey?: boolean },
) => Promise<T>;

export interface RoomsStore {
  readonly access?: RoomsSource["access"];
  readonly run: <K extends OpName>(
    name: K,
    input: OpInput<K>,
    options?: BatchOptions,
  ) => Promise<OpResult<K>>;
  /**
   * The snapshot that the store draws, for a part of the card panel that reads live state (machines, card issues).
   * Optional: a test or a narrow caller may hand a store without it, and the part then shows no live state.
   */
  readonly snapshot?: RoomsSnapshot | null;
  readonly runBatch: (calls: readonly Call[], options?: BatchOptions) => Promise<readonly OpResult<OpName>[]>;
  readonly setNotice: (notice: string | UndoNotice | ViewNotice | null) => void;
  readonly trackAction: TrackAction;
}

/** The `card.move` of each card that is not in `toRoomId` yet. */
export const moveCalls = (cards: readonly Card[], toRoomId: RoomId): Call[] =>
  cards
    .filter((card) => card.roomId !== toRoomId)
    .map((card) => ({ name: "card.move", input: { cardId: card.id, toRoomId } }));

/**
 * Moves cards, one `card.move` each, in one batch that stops at the first refusal. A Folder that the move leaves empty
 * goes too (`room.delete`), so no empty Folder stays behind. `dismantled`: the Folders that are gone. Undo brings each
 * change back one at a time.
 */
export async function moveCards(
  store: RoomsStore,
  graph: Graph,
  cards: readonly Card[],
  toRoomId: RoomId,
  { onLanded, keeps, ...options }: MoveOptions = {},
): Promise<{
  readonly ok: boolean;
  /** The move did not happen yet: somebody has to say yes first. */
  readonly waits?: boolean;
  readonly dismantled: readonly RoomId[];
}> {
  const folders = emptiedFolders(graph, cards, toRoomId).filter((folder) => !keeps?.(folder));
  const moves = moveCalls(cards, toRoomId);
  // Limit: a refused `room.delete` also stops the deletes after it. Revisit when a move can succeed where a delete fails.
  const deletes: readonly Call[] = folders.map((folder) => ({
    name: "room.delete",
    input: { roomId: folder.id },
  }));
  const movesLanded = (results: readonly OpResult<OpName>[]) =>
    results.length >= moves.length && results.slice(0, moves.length).every((result) => result.ok);
  const results = await store.runBatch([...moves, ...deletes], {
    ...options,
    onCommit: (done) => {
      if (movesLanded(done)) onLanded?.();
    },
  });
  if (!movesLanded(results)) {
    const last = results.at(-1);
    return { ok: false, waits: last !== undefined && "askId" in last, dismantled: [] };
  }
  const gone = folders.filter((_, index) => results[moves.length + index]?.ok === true);
  const names = gone.map((folder) => folder.name).join(", ");
  const [moved] = cards.filter((card) => card.roomId !== toRoomId);
  if (moved === undefined) return { ok: true, dismantled: [] };
  const what = moves.length === 1 ? cardFace(moved).title : `${moves.length} cards`;
  const folder =
    gone.length === 0
      ? ""
      : gone.length === 1
        ? ` Folder ${names} was empty, so it is gone.`
        : ` Folders ${names} were empty, so they are gone.`;
  store.setNotice(
    undoable(`Moved ${what} to ${graph.rooms.get(toRoomId)?.name ?? toRoomId}.${folder}`, results),
  );
  return { ok: true, dismantled: gone.map((folder) => folder.id) };
}
