// The Rooms store: the server snapshot, the optimistic view over it (`useOptimistic`), the session Undo stack,
// and the live socket. Every op reloads the snapshot, so the Worker stays the source of truth.
import type { Card, ChangeId, Graph, OpInput, OpName, OpResult, RoomId } from "@kitshn/core/client";
import { startTransition, useEffect, useEffectEvent, useOptimistic, useRef, useState } from "react";
import { LAYOUT_SCOPE } from "../lib/kernel.ts";
import { resultNotice } from "../lib/op.ts";
import type { LiveStatus } from "../lib/ws.ts";
import { applyCall } from "./apply.ts";
import { emptiedFolders } from "./model.ts";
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
  return changeId === null ? stack : [...stack, changeId];
}

export function useRooms(source: RoomsSource, onEvent: (event: LiveEvent) => void) {
  const [snapshot, setSnapshot] = useState<RoomsSnapshot | null>(null);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [undo, setUndo] = useState<readonly ChangeId[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [live, setLive] = useState<LiveStatus>("connecting");
  const [view, addOptimistic] = useOptimistic(snapshot, (current: RoomsSnapshot | null, call: Call) =>
    current === null ? null : applyCall(current, call, optimisticId(call)),
  );

  /** The runs under way. A live event that lands meanwhile waits: the run reloads once when it ends. */
  const running = useRef(0);
  const missed = useRef(false);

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
    if (event.type === "graph.changed" || (event.type === "layout.changed" && event.scope === LAYOUT_SCOPE)) {
      // A reload in the middle of a run would draw a half-done state between two optimistic ones.
      if (running.current > 0) missed.current = true;
      else void reload();
    }
    onEvent(event);
  });

  useEffect(() => {
    void reload();
    return source.subscribe(handle, setLive);
    // `reload` reads only `source`, so the effect depends on `source` alone.
  }, [source]);

  /**
   * Runs ops in order, with the optimistic result of all of them at once, and stops at the first refusal. The
   * snapshot reloads once at the end, so a batch never draws a half-done state. Resolves with one result per op that
   * ran: fewer than `calls` after a refusal.
   */
  const runBatch = (calls: readonly Call[]): Promise<readonly OpResult<OpName>[]> =>
    new Promise((resolve, reject) => {
      if (calls.length === 0) {
        resolve([]);
        return;
      }
      running.current += 1;
      startTransition(async () => {
        for (const call of calls) addOptimistic(call);
        const results: OpResult<OpName>[] = [];
        try {
          for (const call of calls) {
            // `Call` keeps `name` and `input` in step, but TypeScript cannot follow that into the generic.
            const result: OpResult<OpName> = await source.call(call.name, call.input as never);
            results.push(result);
            if (!result.ok) break;
          }
          // The live events that this run missed are in this load too.
          const stale = results.some((result) => result.ok) || missed.current;
          missed.current = false;
          const next = stale ? await source.load() : null;
          startTransition(() => {
            if (next !== null) setSnapshot(next);
            const last = results.at(-1);
            if (last !== undefined) setNotice(resultNotice(last));
            setUndo((stack) =>
              results.reduce((done, result, index) => undoAfter(done, calls[index], result), stack),
            );
          });
          resolve(results);
        } catch (error) {
          setNotice(`The change did not reach kitshn: ${String(error)}`);
          reject(error instanceof Error ? error : new Error(String(error)));
        } finally {
          running.current -= 1;
          if (running.current === 0 && missed.current) {
            missed.current = false;
            void reload();
          }
        }
      });
    });

  /** Runs one op with an instant optimistic result. Resolves with the Worker's answer. */
  const runCall = async (call: Call): Promise<OpResult<OpName>> => {
    const [result] = await runBatch([call]);
    if (result === undefined) throw new Error(`runCall: no result for ${call.name}`);
    return result;
  };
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
    runBatch,
    undo: undoLast,
    canUndo: undo.length > 0,
    notice,
    setNotice,
    /** The site metadata cache of the source, for the tiles and the card panel. */
    siteMeta: source.siteMeta,
  };
}

export type RoomsStore = Pick<ReturnType<typeof useRooms>, "run" | "runBatch" | "setNotice">;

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
): Promise<{ readonly ok: boolean; readonly dismantled: readonly RoomId[] }> {
  const folders = emptiedFolders(graph, cards, toRoomId);
  const moves: readonly Call[] = cards
    .filter((card) => card.roomId !== toRoomId)
    .map((card) => ({ name: "card.move", input: { cardId: card.id, toRoomId } }));
  // Limit: a refused `room.delete` also stops the deletes after it. Revisit when a move can succeed where a delete fails.
  const deletes: readonly Call[] = folders.map((folder) => ({
    name: "room.delete",
    input: { roomId: folder.id },
  }));
  const results = await store.runBatch([...moves, ...deletes]);
  if (results.length < moves.length || results.slice(0, moves.length).some((result) => !result.ok))
    return { ok: false, dismantled: [] };
  const gone = folders.filter((_, index) => results[moves.length + index]?.ok === true);
  const names = gone.map((folder) => folder.name).join(", ");
  if (gone.length === 1) store.setNotice(`Folder ${names} was empty, so it is gone. Undo brings it back.`);
  if (gone.length > 1)
    store.setNotice(`Folders ${names} were empty, so they are gone. Undo brings them back.`);
  return { ok: true, dismantled: gone.map((folder) => folder.id) };
}
