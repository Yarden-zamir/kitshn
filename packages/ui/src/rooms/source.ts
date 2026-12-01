// Where the Rooms app reads the graph and sends ops. `httpRoomsSource` talks to the Worker; demo.ts fakes it.
import type { CardId, GraphInput, OpInput, OpName, OpResult, RoomId } from "@kitshn/core/client";
import type { AskView } from "../ask/model.ts";
import { httpSource, type AskSource } from "../ask/source.ts";
import { callOp } from "../lib/op.ts";
import { connectLive, liveUrl, type LiveStatus } from "../lib/ws.ts";
import type { StreamSource } from "../viewers/LiveStreamViewer.tsx";

/** One op call. The union keeps `name` and `input` in step. */
export type Call = { readonly [K in OpName]: { readonly name: K; readonly input: OpInput<K> } }[OpName];

export interface RoomsSnapshot {
  readonly graph: GraphInput;
  readonly paused: boolean;
}

/** The live events of the Worker (packages/edge/src/v3/kernel/events.ts). They carry ids only. */
export type LiveEvent =
  | { readonly type: "graph.changed"; readonly changeId: string | null }
  | { readonly type: "ask.created"; readonly askId: string }
  | { readonly type: "ask.answered"; readonly askId: string; readonly state: "approved" | "denied" }
  | { readonly type: "job.updated"; readonly jobId: string; readonly state: string };

export interface RoomsSource {
  readonly load: () => Promise<RoomsSnapshot>;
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const EVENT_TYPES = ["graph.changed", "ask.created", "ask.answered", "job.updated"] as const;

export const isLiveEvent = (value: unknown): value is LiveEvent =>
  isRecord(value) && EVENT_TYPES.some((type) => type === value.type);

async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

/**
 * The kernel has no graph read route yet (WP2.1 pushes ids only), so this reads `GET /api/graph` and expects
 * a `RoomsSnapshot`. Revisit when the kernel defines the graph read path for tabs.
 */
export const httpRoomsSource: RoomsSource = {
  async load() {
    const body = await getJson("/api/graph");
    if (!isRecord(body) || !isRecord(body.graph) || typeof body.paused !== "boolean")
      throw new Error("/api/graph: the answer is not a graph snapshot");
    const graph = body.graph;
    for (const noun of ["rooms", "cards", "wires", "members"] as const)
      if (!Array.isArray(graph[noun])) throw new Error(`/api/graph: the graph has no ${noun} list`);
    return body as unknown as RoomsSnapshot;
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
  // Limit: the kernel Ask view (packages/edge/src/v3/kernel/asks.ts) does not have the `AskView` shape yet,
  // as with `httpSource`. Revisit when the kernel and the Approval UI agree on one Ask read shape.
  async inbox() {
    const body = await getJson("/api/asks/pending");
    if (!isRecord(body) || !Array.isArray(body.asks)) throw new Error("/api/asks/pending: no asks list");
    return body.asks as AskView[];
  },
  logs: () => null,
  rename: null,
  upload: null,
};
