// The Rooms store: the server snapshot, the optimistic view over it (`useOptimistic`), the session Undo stack,
// and the live socket. Every op reloads the snapshot, so the Worker stays the source of truth.
import type { Card, ChangeId, Graph, OpInput, OpName, OpResult, RoomId } from "@kitshn/core/client";
import { startTransition, useEffect, useEffectEvent, useOptimistic, useState } from "react";
import { LAYOUT_SCOPE } from "../lib/kernel.ts";
import { resultNotice } from "../lib/op.ts";
import type { LiveStatus } from "../lib/ws.ts";
import { applyCall } from "./apply.ts";
import { emptiedFolder } from "./model.ts";
import type { Call, LiveEvent, RoomsSnapshot, RoomsSource } from "./source.ts";

export type Load =
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  | { readonly status: "failed"; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const changeIdOf = (data: unknown): ChangeId | null =>
  isRecord(data) && typeof data.changeId === "string" ? (data.changeId as ChangeId) : null;

/** The id that the optimistic view gives to a room or Wire that a call creates. Pure, so React may replay it. */
const optimisticId = (call: Call) => `optimistic-${call.name}`;

export function useRooms(source: RoomsSource, onEvent: (event: LiveEvent) => void) {
  const [snapshot, setSnapshot] = useState<RoomsSnapshot | null>(null);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [undo, setUndo] = useState<readonly ChangeId[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [live, setLive] = useState<LiveStatus>("connecting");
  const [view, addOptimistic] = useOptimistic(snapshot, (current: RoomsSnapshot | null, call: Call) =>
    current === null ? null : applyCall(current, call, optimisticId(call)),
  );

  const reload = async () => {
    try {
      const next = await source.load();
      startTransition(() => {
        setSnapshot(next);
        setLoad({ status: "ready" });
      });
    } catch (error) {
      setLoad({ status: "failed", message: String(error) });
    }
  };
  const handle = useEffectEvent((event: LiveEvent) => {
    if (event.type === "graph.changed" || (event.type === "layout.changed" && event.scope === LAYOUT_SCOPE))
      void reload();
    onEvent(event);
  });

  useEffect(() => {
    void reload();
    return source.subscribe(handle, setLive);
    // `reload` reads only `source`, so the effect depends on `source` alone.
  }, [source]);

  /** Runs one op with an instant optimistic result. Resolves with the Worker's answer. */
  const runCall = (call: Call): Promise<OpResult<OpName>> =>
    new Promise((resolve, reject) => {
      startTransition(async () => {
        addOptimistic(call);
        try {
          // `Call` keeps `name` and `input` in step, but TypeScript cannot follow that into the generic.
          const result: OpResult<OpName> = await source.call(call.name, call.input as never);
          const next = result.ok ? await source.load() : null;
          startTransition(() => {
            if (next !== null) setSnapshot(next);
            setNotice(resultNotice(result));
            // An Undo from History can undo an older change than the last one of this tab.
            if (result.ok && call.name === "change.undo") {
              const undone = call.input.changeId;
              setUndo((stack) => stack.filter((changeId) => changeId !== undone));
            } else {
              const changeId = result.ok ? changeIdOf(result.data) : null;
              if (changeId !== null) setUndo((stack) => [...stack, changeId]);
            }
          });
          resolve(result);
        } catch (error) {
          setNotice(`The change did not reach kitshn: ${String(error)}`);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  /** `runCall` with the output typed by op name. */
  const run = <K extends OpName>(name: K, input: OpInput<K>) =>
    runCall({ name, input } as Call) as Promise<OpResult<K>>;

  const undoLast = () => {
    const changeId = undo.at(-1);
    if (changeId !== undefined) void run("change.undo", { changeId });
  };

  return {
    snapshot: view,
    load,
    live,
    reload,
    run,
    runCall,
    undo: undoLast,
    canUndo: undo.length > 0,
    notice,
    setNotice,
  };
}

/**
 * Moves a card. A Folder that the move leaves empty goes too (`room.delete`), so no empty Folder stays behind.
 * `dismantled`: the id of that Folder once it is gone. Undo brings it back (two changes: delete, then move).
 */
export async function moveCard(
  store: Pick<ReturnType<typeof useRooms>, "run" | "setNotice">,
  graph: Graph,
  card: Card,
  toRoomId: RoomId,
): Promise<{ readonly ok: boolean; readonly dismantled: RoomId | null }> {
  const folder = emptiedFolder(graph, card, toRoomId);
  const moved = await store.run("card.move", { cardId: card.id, toRoomId });
  if (!moved.ok || folder === null) return { ok: moved.ok, dismantled: null };
  const deleted = await store.run("room.delete", { roomId: folder.id });
  if (!deleted.ok) return { ok: true, dismantled: null };
  store.setNotice(`Folder ${folder.name} was empty, so it is gone. Undo brings it back.`);
  return { ok: true, dismantled: folder.id };
}
