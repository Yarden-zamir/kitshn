// The IPC protocol between the daemon and the child that runs the recipe callback of one delivery in a checkout of
// its repo (`RECIPE_CHILD` of kitshn/recipe-callback, started by recipe-handler.ts with the machine's Bun or Node).
// The daemon sends `start` with the `kitshn` module, the child asks for heartbeats and sends its outcome. A callback
// that throws sends `failed` with no message, as a message may hold a secret.
import type { Outcome } from "@kitshn/core/client";

/** What the child needs of the delivery; its folder is its working directory. */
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
  /** The copy of the file that the event is about. Missing for an event without one. */
  readonly file?: { readonly path: string };
}

export type ToChild =
  | {
      readonly type: "start";
      readonly start: ChildStart & {
        /** The `kitshn` module that the recipe imports (`runtimeModule` of kitshn/recipe-callback). */
        readonly runtime: { readonly source: string; readonly format: "module" | "module-typescript" };
      };
    }
  | { readonly type: "heartbeat"; readonly id: number; readonly status: "ok" | "fenced" | "canceled" }
  | { readonly type: "heartbeat"; readonly id: number; readonly error: string };

export type FromChild =
  | { readonly type: "ready" }
  | { readonly type: "heartbeat"; readonly id: number; readonly checkpoint?: unknown }
  | { readonly type: "outcome"; readonly outcome: Outcome }
  | { readonly type: "failed" }
  /** The runtime cannot run a recipe, such as a Node before 24. */
  | { readonly type: "unsupported" };
