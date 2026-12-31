// The review of a share with an address that nobody on the map has: `wire.share` creates the guest and the Wire in one
// change. `state.access` cannot preview a Member that does not exist, so this review says what the call does.
import {
  addressNotes,
  addressesOf,
  asTarget,
  endText,
  kernelRequirements,
  targetKey,
  type AskId,
  type Graph,
  type OpInput,
  type OpOutput,
  type OpResult,
} from "@kitshn/core/client";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { mapRequestWatcher } from "../lib/map-requests.ts";
import { ASK_HOLD_MS, useHold } from "../lib/reload.ts";
import { Address, AddressCheck } from "../primitives/Address.tsx";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { PluginOpResult } from "../lib/op.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";
import { kernelCall } from "./apply.ts";
import { gateOptionsOf, gateOf, kernelGate } from "./impact.ts";
import { approverTrouble, limits, titleOf } from "./sharing.ts";

export type ShareInput = OpInput<"wire.share">;
type Shared = OpOutput<"wire.share">["wires"][number];
/** One request to share. Its id stays until its outcome is known, so that sending it again never shares twice. */
interface Request {
  readonly requestId: string;
  readonly input: ShareInput;
  readonly askId: AskId | null;
  /** The reply was lost, so kitshn may have shared already. */
  readonly lost?: boolean;
}
type Stage = Request & { readonly error: string | null };
const CHANGED = "This share was made, and somebody changed it since. Look at who has access.";
const LOST = "The reply was lost. Try again: it is the same request, so nobody gets access twice.";

/** The one address of a share that this editor makes. */
export const guestOf = ({ who }: ShareInput) =>
  who.flatMap((each) => ("create" in each ? [each.create.externalId] : []))[0] ?? "";

function saved(key: string): readonly Request[] {
  try {
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    return Array.isArray(items)
      ? items.filter((item: Request) => item?.requestId && Array.isArray(item.input?.who))
      : [];
  } catch {
    return [];
  }
}
/** Whether this tab keeps `items`, so that another view loses nothing. */
function save(key: string, items: readonly Request[]) {
  try {
    sessionStorage.setItem(key, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

const CAN = { view: "Can view", use: "Can use", control: "Can control" } as const;

export function useGuestShare(props: {
  /** Names this viewer and target in the storage of the tab. */
  readonly storageKey: string;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly runCall: ReturnType<typeof useRooms>["runCall"];
  readonly onShared: (shared: Shared) => void;
}) {
  const { storageKey, graph, snapshot, now, runCall } = props;
  const [stage, setStage] = useState<Stage | null>(null);
  const [requests, setRequests] = useState(() => saved(storageKey));
  const [kept, setKept] = useState(true);
  const [busy, setBusy] = useState(false);
  /** Whom the request waits for, while this page hears of its answer. null: it does not. */
  const [waitsFor, setWaitsFor] = useState<string | null>(null);
  const lock = useRef(false);
  useHold(stage !== null, ASK_HOLD_MS);
  /** This tab keeps the request on screen, so that another view loses nothing. */
  const sent = kept && requests.some((each) => each.requestId === stage?.requestId);
  useHold(stage !== null && !sent);

  /** Forgets the request, or keeps `item` in its place. */
  const remember = (requestId: string, item?: Request) => {
    const next = requests.filter((each) => each.requestId !== requestId);
    if (item) next.unshift(item);
    setRequests(next);
    setKept(save(storageKey, next));
  };
  const locked = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await work();
    } catch {
      setStage(
        (now) => now && { ...now, error: "Change unconfirmed. Check Activity and current access first." },
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  /** What the rule says about `input`, and whether the passkey of the viewer helps with any of it. */
  const gateFor = (input: ShareInput) => {
    const call = kernelCall({ name: "wire.share", input });
    const options = gateOptionsOf(snapshot);
    const { kind } = kernelGate(graph, snapshot.viewer, call, now, options);
    // Who may not create people still shares the target itself, which can need a passkey of its own.
    const own = kernelRequirements(graph, call).filter(
      (need) => targetKey(asTarget(need)) === targetKey(asTarget(input)),
    );
    const passkey = [kind, gateOf(graph, snapshot.viewer, own, now, options).kind].includes("passkey");
    return { waits: kind === "ask" || kind === "deny", passkey };
  };
  /** `made`: the approval made the share already, so the same call only reads it, and needs no passkey. */
  const send = async ({ requestId, input, askId }: Request, made = false) => {
    const passkey = !made && gateFor(input).passkey;
    // The page can reload before the answer. A new request would then have another end and share a second time.
    remember(requestId, { requestId, input, askId, lost: true });
    const answer = (await runCall(
      { name: "wire.share", input },
      { click: !made, quiet: true, ...(passkey && { passkey }), sharing: { requestId } },
    ).catch(() => null)) as OpResult<"wire.share"> | null;
    if (answer?.ok) {
      remember(requestId);
      setStage(null);
      props.onShared(answer.data.wires[0]!);
    } else if (answer && "askId" in answer) {
      const request = { requestId, input, askId: answer.askId };
      remember(requestId, request);
      setStage({ ...request, error: null });
    } else if (!answer || answer.error.code === "internal") {
      const request = { requestId, input, askId, lost: true };
      remember(requestId, request);
      setStage({ ...request, error: LOST });
    } else if (made) {
      remember(requestId);
      setStage({ requestId: crypto.randomUUID(), input, askId: null, error: CHANGED });
    } else {
      // A refusal ends the request, unless an approval still waits for it.
      const request = { requestId: askId ? requestId : crypto.randomUUID(), input, askId };
      remember(requestId, askId ? request : undefined);
      setStage({ ...request, error: answer.error.message });
    }
  };
  /** Sends the same share again once it is approved, for the link and the text. After a refusal it would ask again. */
  const finish = async (now: Stage, askId: AskId) => {
    const ended = { askId: null, requestId: crypto.randomUUID() };
    const answer = await runCall({ name: "ask.read", input: { askId } });
    if (!answer.ok) {
      const gone = "error" in answer && answer.error.code === "not-found";
      if (gone) remember(now.requestId);
      setStage({
        ...now,
        ...(gone && ended),
        error: "error" in answer ? answer.error.message : null,
      });
      return;
    }
    const { state, next, nextAction } = answer.data as OpOutput<"ask.read">;
    if (nextAction?.kind === "retryExact" || nextAction?.kind === "done")
      return send(now, nextAction.kind === "done");
    const waits = state === "pending" || (nextAction?.kind === "verify" && nextAction.reason === "paused");
    if (!waits) remember(now.requestId);
    setStage({ ...now, ...(!waits && ended), error: next });
  };
  const asked = stage?.lost ? null : (stage?.askId ?? null);
  const answered = useEffectEvent(() => void (stage && asked && locked(() => finish(stage, asked))));
  /** The notice of the map takes over again once the person leaves. */
  const cancelled = useRef<AskId | null>(null);
  const leave = useEffectEvent((askId: AskId, { input, requestId }: Request) => {
    if (cancelled.current === askId) return;
    const again = () =>
      runCall(
        { name: "wire.share", input },
        { quiet: true, sharing: { requestId } },
      ) as Promise<PluginOpResult>;
    mapRequestWatcher()?.(askId, { op: "wire.share", retry: again });
  });
  // Nobody has to press: the text to send shows here as soon as the approval made the share.
  useEffect(() => {
    const follow = mapRequestWatcher();
    if (asked === null || !stage || !follow) return;
    let over = false;
    const end = () => {
      over = true;
      setWaitsFor(null);
      answered();
    };
    const stop = follow(asked, {
      op: "wire.share",
      retry: null,
      reader: { waits: setWaitsFor, ready: end, closed: end, lost: () => setWaitsFor(null) },
    });
    return () => {
      setWaitsFor(null);
      if (over) return;
      stop();
      leave(asked, stage);
    };
  }, [asked]);
  const cancel = ({ requestId, askId, lost }: Request) =>
    locked(async () => {
      if (!askId || lost) {
        remember(requestId);
        setStage(null);
        return;
      }
      const answer = await runCall({ name: "ask.cancel", input: { askId } });
      if (!answer.ok && "error" in answer && answer.error.code !== "not-found") {
        setStage((now) => now && { ...now, error: answer.error.message });
        return;
      }
      cancelled.current = askId;
      remember(requestId);
      setStage(null);
    });
  const back = () => {
    if (!busy) setStage(null);
  };

  const review = (now: Stage) => {
    const { input, askId, lost, error } = now;
    const address = guestOf(input);
    const { waits, passkey } = gateFor(input);
    const trouble = approverTrouble(graph, input, props.now, snapshot.admin);
    // A viewer who sees only a part of the map learns nothing here about an address that may be on it.
    const notes = snapshot.admin ? addressNotes(address, addressesOf(graph.members.values())) : [];
    return (
      <>
        <h3>Review access</h3>
        <div className="share-note share-guest">
          <Address address={address} />
          <Tag tone="violet">New guest</Tag>
          <p>
            {CAN[input.level]} <bdi>{titleOf(graph, input)}</bdi> {endText(input.endsAt, input.timeZone)}
          </p>
          {limits(graph, input) && <p>{limits(graph, input)}</p>}
        </div>
        {trouble && <p className="share-warning">{trouble}</p>}
        {notes.map((note) => (
          <p className="share-warning" key={note.kind + ("address" in note ? note.address : "")}>
            <AddressCheck address={address} note={note} />
          </p>
        ))}
        <p>
          A guest gets only what is shared with them, and leaves the map with their last share.
          {waits && !askId && " Somebody who controls the whole map must approve this first."}
        </p>
        {waits && !askId && (
          <p>If this person is here already, go back and choose their name. That needs no new person.</p>
        )}
        {passkey && <p>Your passkey is required.</p>}
        {askId && !lost && (
          <p role="status">
            {waitsFor === null
              ? "The access starts by itself with the approval. Finish sharing then shows the text to send."
              : `${waitsFor} The access then starts by itself, and the text to send shows here.`}
          </p>
        )}
        {error && (
          <p role="alert" className="share-warning">
            {error}
          </p>
        )}
        <div className="share-line">
          <Button disabled={busy} onClick={back}>
            {askId || lost ? "View access" : "Back"}
          </Button>
          {askId && (
            <>
              <a target="_blank" rel="noreferrer" href={"/ask/" + encodeURIComponent(askId)}>
                Open approval
              </a>
              {!lost && (
                <Button disabled={busy} onClick={() => void cancel(now)}>
                  Cancel request
                </Button>
              )}
            </>
          )}
          {waitsFor === null && (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void locked(() => (askId && !lost ? finish(now, askId) : send(now)))}
            >
              {busy
                ? "Updating…"
                : lost
                  ? "Try again"
                  : askId
                    ? "Finish sharing"
                    : waits
                      ? "Request approval"
                      : "Share"}
            </Button>
          )}
        </div>
      </>
    );
  };

  return {
    active: stage !== null,
    /** This tab keeps the request, so the draft behind it holds nothing any more. */
    sent,
    busy,
    back,
    start: (input: ShareInput) =>
      setStage({ requestId: crypto.randomUUID(), input, askId: null, error: null }),
    controls: stage && review(stage),
    waiting: requests.map((request) => (
      <div className="share-note" key={request.requestId}>
        <p>
          Share with <Address address={guestOf(request.input)} /> · {request.input.level} ·{" "}
          {[endText(request.input.endsAt, request.input.timeZone), limits(graph, request.input)]
            .filter(Boolean)
            .join(" · ")}
          {request.lost && " · the reply was lost"}
        </p>
        <div className="share-line">
          <Button disabled={busy} onClick={() => setStage({ ...request, error: request.lost ? LOST : null })}>
            {request.lost ? "Resume request" : "Resume approval"}
          </Button>
          <Button disabled={busy} onClick={() => void cancel(request)}>
            {request.lost ? "Dismiss" : "Cancel request"}
          </Button>
        </div>
      </div>
    )),
  };
}
