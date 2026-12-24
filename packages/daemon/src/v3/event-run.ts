// The IPC protocol between the daemon and the child that runs the recipe callback of one delivery in a checkout of
// its repo (`RECIPE_CHILD` of kitshn/recipe-callback, started by recipe-handler.ts with the machine's Bun or Node).
// The daemon sends `start` with the `kitshn` module, the child asks for heartbeats and sends its outcome. A callback
// that throws sends `failed` with no message, as a message may hold a secret.
import type { Outcome } from "@kitshn/core/client";
import { repoSlug } from "kitshn";
import type { runtimeModule } from "kitshn/recipe-callback";
import type { Lease } from "./deliveries.ts";
import { type CheckoutRequest, decodeFullName } from "./event-checkout.ts";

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

/** What a function gets that builds a commit (`BUILD_CHILD` of kitshn/recipe-callback), as JSON on its stdin. */
export interface BuildStart extends Pick<ChildStart, "name" | "inputs" | "event" | "attempt"> {
  /** The checkout of the deploy, where the child starts. It goes to `commit` right before the call. */
  readonly folder: string;
  readonly commit?: string;
  readonly runtime: ReturnType<typeof runtimeModule>;
}

/** What every function gets, from its lease and the repo of its code. */
export function callOf(name: string, lease: Lease, repo: CheckoutRequest["repo"], zone: string | null) {
  if (zone === null) throw new Error("kitshn has named no zone for this machine yet");
  const [owner, repoName] = decodeFullName(repo.fullName).split("/") as [string, string];
  return {
    name,
    inputs: { zone, zones: [zone], repo: { owner, name: repoName, slug: repoSlug(repoName) } },
    event: lease.event,
    attempt: lease.attempt,
  };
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
