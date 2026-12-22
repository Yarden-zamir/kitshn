// The review of a share with an address that nobody on the map has: `wire.share` creates the guest and the Wire in one
// change. `state.access` cannot preview a Member that does not exist, so this review says what the call does.
import {
  addressNotes,
  addressNoteText,
  addressesOf,
  endText,
  type AskId,
  type Graph,
  type OpInput,
  type OpOutput,
  type OpResult,
} from "@kitshn/core/client";
import { useRef, useState } from "react";
import { ASK_HOLD_MS, useHold } from "../lib/reload.ts";
import { Address } from "../primitives/Address.tsx";
import { Button } from "../primitives/Button.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";
import { kernelCall } from "./apply.ts";
import { kernelGate } from "./impact.ts";
import { titleOf } from "./sharing.ts";

export type ShareInput = OpInput<"wire.share">;
type Shared = OpOutput<"wire.share">["wires"][number];
interface Waiting {
  readonly askId: AskId;
  readonly input: ShareInput;
}
type Stage = { readonly input: ShareInput; readonly askId: AskId | null; readonly error: string | null };

/** The one address of a share that this editor makes. */
export const guestOf = ({ who }: ShareInput) =>
  who.flatMap((each) => ("create" in each ? [each.create.externalId] : []))[0] ?? "";

function saved(key: string): readonly Waiting[] {
  try {
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    return Array.isArray(items)
      ? items.filter((item: Waiting) => item?.askId && Array.isArray(item.input?.who))
      : [];
  } catch {
    return [];
  }
}
/** Whether this tab keeps `items`, so that another view loses nothing. */
function save(key: string, items: readonly Waiting[]) {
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
  const { storageKey, graph, snapshot, runCall } = props;
  const [stage, setStage] = useState<Stage | null>(null);
  const [requests, setRequests] = useState(() => saved(storageKey));
  const [kept, setKept] = useState(true);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  useHold(stage !== null, ASK_HOLD_MS);
  useHold(stage !== null && !(stage.askId && kept));

  /** Forgets the request `old`, and keeps `item`. */
  const remember = (old: AskId | null, item?: Waiting) => {
    const next = requests.filter((each) => each.askId !== old && each.askId !== item?.askId);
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
  const send = async ({ input, askId }: Stage) => {
    const answer = (await runCall({ name: "wire.share", input }, { click: true })) as OpResult<"wire.share">;
    if (answer.ok) {
      remember(askId);
      setStage(null);
      props.onShared(answer.data.wires[0]!);
    } else if ("askId" in answer) {
      remember(askId, { askId: answer.askId, input });
      setStage({ input, askId: answer.askId, error: null });
    } else setStage({ input, askId, error: answer.error.message });
  };
  /** Sends the same share again once it is approved. Sending it after a refusal would ask the approver again. */
  const finish = async (now: Stage, askId: AskId) => {
    const answer = await runCall({ name: "ask.read", input: { askId } });
    if (!answer.ok) {
      const gone = "error" in answer && answer.error.code === "not-found";
      if (gone) remember(askId);
      setStage({
        ...now,
        askId: gone ? null : askId,
        error: "error" in answer ? answer.error.message : null,
      });
      return;
    }
    const { state, next, nextAction } = answer.data as OpOutput<"ask.read">;
    if (nextAction?.kind === "retryExact") return send(now);
    const waits = state === "pending" || (nextAction?.kind === "verify" && nextAction.reason === "paused");
    if (!waits) remember(askId);
    setStage({ ...now, askId: waits ? askId : null, error: next });
  };
  const cancel = (askId: AskId) =>
    locked(async () => {
      const answer = await runCall({ name: "ask.cancel", input: { askId } });
      if (!answer.ok && "error" in answer && answer.error.code !== "not-found") {
        setStage((now) => now && { ...now, error: answer.error.message });
        return;
      }
      remember(askId);
      setStage(null);
    });
  const back = () => {
    if (!busy) setStage(null);
  };

  const review = (now: Stage) => {
    const { input, askId, error } = now;
    const address = guestOf(input);
    const call = kernelCall({ name: "wire.share", input });
    const { admin: complete, pauseMode } = snapshot;
    const gate = kernelGate(graph, snapshot.viewer, call, props.now, { complete, pauseMode }).kind;
    const waits = gate === "ask" || gate === "deny";
    // A viewer who sees only a part of the map learns nothing here about an address that may be on it.
    const notes = complete ? addressNotes(address, addressesOf(graph.members.values())) : [];
    return (
      <>
        <h3>Review access</h3>
        <div className="share-note share-guest">
          <Address address={address} />
          <Tag tone="violet">New guest</Tag>
          <p>
            {CAN[input.level]} <bdi>{titleOf(graph, input)}</bdi> {endText(input.endsAt, input.timeZone)}
          </p>
        </div>
        {notes.map((note) => (
          <p className="share-warning" key={note.kind + ("address" in note ? note.address : "")}>
            {addressNoteText(address, note)}
          </p>
        ))}
        <p>
          A guest gets only what is shared with them, and leaves the map with their last share.
          {waits && !askId && " Somebody who controls the whole map must approve this first."}
        </p>
        {askId && <p role="status">Waits for approval. Then choose Finish sharing.</p>}
        {error && (
          <p role="alert" className="share-warning">
            {error}
          </p>
        )}
        <div className="share-line">
          <Button disabled={busy} onClick={back}>
            {askId ? "View access" : "Back"}
          </Button>
          {askId && (
            <>
              <a target="_blank" rel="noreferrer" href={"/ask/" + encodeURIComponent(askId)}>
                Open approval
              </a>
              <Button disabled={busy} onClick={() => void cancel(askId)}>
                Cancel request
              </Button>
            </>
          )}
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void locked(() => (askId ? finish(now, askId) : send(now)))}
          >
            {busy ? "Updating…" : askId ? "Finish sharing" : waits ? "Request approval" : "Share"}
          </Button>
        </div>
      </>
    );
  };

  return {
    active: stage !== null,
    /** This tab keeps the request, so the draft behind it holds nothing any more. */
    sent: stage?.askId != null && kept,
    busy,
    back,
    start: (input: ShareInput) => setStage({ input, askId: null, error: null }),
    controls: stage && review(stage),
    waiting: requests.map((request) => (
      <div className="share-note" key={request.askId}>
        <p>
          Share with <Address address={guestOf(request.input)} /> · {request.input.level} ·{" "}
          {endText(request.input.endsAt, request.input.timeZone)}
        </p>
        <div className="share-line">
          <Button disabled={busy} onClick={() => setStage({ ...request, error: null })}>
            Resume approval
          </Button>
          <Button disabled={busy} onClick={() => void cancel(request.askId)}>
            Cancel request
          </Button>
        </div>
      </div>
    )),
  };
}
