// The live events that the Durable Object pushes to open tabs over the Hibernatable WebSocket.
// Events carry ids only: a tab reads the details through `/op`, `/api/state` or the Ask API, which check access.
import type { AskId, ChangeId, MemberId } from "@kitshn/core";

export type LiveEvent =
  /** `changeId: null` for a change outside History: a Pause or a Wire that expired. */
  | { readonly type: "graph.changed"; readonly changeId: ChangeId | null }
  /** A `ui_layout` scope changed. It never changes access. */
  | { readonly type: "layout.changed"; readonly scope: string }
  | { readonly type: "ask.created"; readonly askId: AskId }
  | { readonly type: "ask.answered"; readonly askId: AskId; readonly state: "approved" | "denied" }
  | { readonly type: "job.updated"; readonly jobId: string; readonly state: string };

/** An event and the leaves whose tabs get it. Ask events go only to the caller and the approvers. */
export interface Broadcast {
  readonly event: LiveEvent;
  readonly to: "all" | readonly MemberId[];
}
