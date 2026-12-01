// Where the Rooms app reads the graph and sends ops. `httpRoomsSource` talks to the Worker; demo.ts fakes it.
import type { CardId, GraphInput, OpInput, OpName, OpResult, RoomId } from "@kitshn/core/client";
import type { AskView } from "../ask/model.ts";
import { httpSource, pendingAskViews, type AskSource } from "../ask/source.ts";
import { LAYOUT_SCOPE, decodeState, getJson, graphOf, isRecord } from "../lib/kernel.ts";
import { callOp } from "../lib/op.ts";
import { connectLive, liveUrl, type LiveStatus } from "../lib/ws.ts";
import type { StreamSource } from "../viewers/LiveStreamViewer.tsx";
import { decodeLayout, type Layout } from "./grid.ts";

/** One op call. The union keeps `name` and `input` in step. */
export type Call = { readonly [K in OpName]: { readonly name: K; readonly input: OpInput<K> } }[OpName];

export interface RoomsSnapshot {
  readonly graph: GraphInput;
  readonly paused: boolean;
  /** The `ui_layout` body of the map scope. */
  readonly layout: Layout;
}

/** The live events of the Worker (packages/edge/src/v3/kernel/events.ts). They carry ids only. */
export type LiveEvent =
  | { readonly type: "graph.changed"; readonly changeId: string | null }
  | { readonly type: "layout.changed"; readonly scope: string }
  | { readonly type: "ask.created"; readonly askId: string }
  | { readonly type: "ask.answered"; readonly askId: string; readonly state: "approved" | "denied" }
  | { readonly type: "job.updated"; readonly jobId: string; readonly state: string };

export interface RoomsSource {
  readonly load: () => Promise<RoomsSnapshot>;
  /** Stores the map arrangement. It never changes access. */
  readonly saveLayout: (layout: Layout) => Promise<void>;
  readonly call: <K extends OpName>(name: K, input: OpInput<K>) => Promise<OpResult<K>>;
  /** Calls `onEvent` for each live event and `onStatus` when the socket opens or drops. Returns the unsubscribe. */
  readonly subscribe: (
    onEvent: (event: LiveEvent) => void,
    onStatus: (status: LiveStatus) => void,
  ) => () => void;
  readonly asks: AskSource;
  /** The pending Asks that this viewer can answer. */
  readonly inbox: () => Promise<readonly AskView[]>;
  /** The live log stream of a card, or null when the source has none. */
  readonly logs: (cardId: CardId) => StreamSource | null;
  /** null: the OpRegistry has no rename op yet, so the map hides rename. */
  readonly rename: ((roomId: RoomId, name: string) => Promise<void>) | null;
  /** null: the source cannot take uploads yet. */
  readonly upload: ((cardId: CardId, file: File) => Promise<void>) | null;
}

const EVENT_TYPES = [
  "graph.changed",
  "layout.changed",
  "ask.created",
  "ask.answered",
  "job.updated",
] as const;

export const isLiveEvent = (value: unknown): value is LiveEvent =>
  isRecord(value) && EVENT_TYPES.some((type) => type === value.type);

/** The Rooms snapshot of a `GET /api/state` body. */
export function snapshotOf(body: unknown): RoomsSnapshot {
  const state = decodeState(body);
  return { graph: graphOf(state), paused: state.paused, layout: decodeLayout(state.uiLayout[LAYOUT_SCOPE]) };
}

export const httpRoomsSource: RoomsSource = {
  load: async () => snapshotOf(await getJson("/api/state")),
  async saveLayout(layout) {
    const response = await fetch("/api/layout", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: LAYOUT_SCOPE, body: layout }),
    });
    if (!response.ok) throw new Error(`/api/layout: HTTP ${response.status}`);
  },
  call: (name, input) => callOp(name, input),
  subscribe(onEvent, onStatus) {
    const connection = connectLive({
      url: liveUrl(window.location),
      onMessage(message) {
        if (isLiveEvent(message)) onEvent(message);
      },
      onStatus,
    });
    return connection.close;
  },
  asks: httpSource,
  inbox: pendingAskViews,
  logs: () => null,
  rename: null,
  upload: null,
};
