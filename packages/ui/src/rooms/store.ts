// The Rooms store: the server snapshot, the optimistic view over it (`useOptimistic`), the session Undo stack,
// and the live socket. Every op reloads the snapshot, so the Worker stays the source of truth.
import type { ChangeId, OpInput, OpName, OpResult } from "@kitshn/core/client";
import { startTransition, useEffect, useEffectEvent, useOptimistic, useState } from "react";
import { LAYOUT_SCOPE } from "../lib/kernel.ts";
import type { LiveStatus } from "../lib/ws.ts";
import { applyCall } from "./apply.ts";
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

/** The text that the map shows for a call that did not run. */
export function resultNotice(result: OpResult<OpName>): string | null {
  if (result.ok) return null;
  if ("askId" in result) return "This change waits for an approval. It runs once someone approves the Ask.";
  return result.error.message;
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
            if (result.ok && call.name === "change.undo") setUndo((stack) => stack.slice(0, -1));
            else {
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
