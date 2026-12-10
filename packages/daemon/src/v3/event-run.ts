// `event-run <folder>`: the hidden mode of this binary that runs the recipe callback of one delivery in a checkout of
// its repo (recipe-handler.ts starts it, never a person). It talks to the daemon over the Bun IPC channel only, so
// what the recipe prints never mixes with it: the daemon sends `start`, the child asks for heartbeats and sends its
// outcome. A callback that throws sends `failed` with no message, as a message may hold a secret.
import type { Outcome } from "@kitshn/core/client";

/** What the child needs of the delivery; `dir` is the folder of its argv. */
export interface ChildStart {
  /** The name of the subscription in the recipe (`handler.export`). */
  readonly name: string;
  readonly inputs: {
    readonly zone: string;
    readonly zones: readonly string[];
    readonly repo: { readonly owner: string; readonly name: string; readonly slug: string };
  };
  readonly event: unknown;
  readonly attempt: number;
  readonly checkpoint: unknown;
}

export type ToChild =
  | { readonly type: "start"; readonly start: ChildStart }
  | { readonly type: "heartbeat"; readonly id: number; readonly status: "ok" | "fenced" | "canceled" }
  | { readonly type: "heartbeat"; readonly id: number; readonly error: string };

export type FromChild =
  | { readonly type: "ready" }
  | { readonly type: "heartbeat"; readonly id: number; readonly checkpoint?: unknown }
  | { readonly type: "outcome"; readonly outcome: Outcome }
  | { readonly type: "failed" };

/** The recipe callback of kitshn (`kitshn/recipe-callback`); loaded only here, in the child. */
type RunRecipeCallback = (options: {
  dir: string;
  name: string;
  inputs: ChildStart["inputs"];
  event: unknown;
  attempt: number;
  checkpoint: unknown;
  heartbeat: (checkpoint?: unknown) => Promise<"ok" | "fenced" | "canceled">;
}) => Promise<Outcome>;

export async function runEventRun(
  folder: string,
  load: () => Promise<RunRecipeCallback> = async () =>
    (await import("kitshn/recipe-callback")).runRecipeCallback,
): Promise<void> {
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("event-run runs only from the kitshn daemon");
  const post = (message: FromChild) =>
    new Promise<void>((resolve) => {
      send(message, undefined, undefined, () => resolve());
    });
  const waiting = new Map<
    number,
    { resolve: (status: "ok" | "fenced" | "canceled") => void; reject: (error: Error) => void }
  >();
  const start = await new Promise<ChildStart>((resolve) => {
    process.on("message", (raw: unknown) => {
      const message = raw as ToChild;
      if (message.type === "start") return resolve(message.start);
      const pending = waiting.get(message.id);
      if (pending === undefined) return;
      waiting.delete(message.id);
      if ("error" in message) pending.reject(new Error(message.error));
      else pending.resolve(message.status);
    });
    void post({ type: "ready" });
  });
  let next = 1;
  const heartbeat = (checkpoint?: unknown) =>
    new Promise<"ok" | "fenced" | "canceled">((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      void post({ type: "heartbeat", id, ...(checkpoint === undefined ? {} : { checkpoint }) });
    });
  let end: FromChild;
  try {
    const runRecipeCallback = await load();
    end = { type: "outcome", outcome: await runRecipeCallback({ dir: folder, ...start, heartbeat }) };
  } catch {
    end = { type: "failed" };
  }
  await post(end);
  process.disconnect?.();
}
