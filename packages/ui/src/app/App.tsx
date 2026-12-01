// The main Rooms app: the topbar, the Rooms map, the Inbox, the card panel and the toasts. main.tsx gives it the
// built-in demo source for `?demo=1`, or the Worker source (`callOp` and `/ws`).
import {
  GraphError,
  buildGraph,
  cardTarget,
  type Card,
  type CardId,
  type Graph,
  type Room,
} from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { useNow } from "../ask/AskApp.tsx";
import type { AskView } from "../ask/model.ts";
import type { LiveStatus } from "../lib/ws.ts";
import { Button } from "../primitives/Button.tsx";
import { Dot, type DotState } from "../primitives/Dot.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { AccessMatrix } from "../rooms/AccessMatrix.tsx";
import { EMPTY_LAYOUT, decodeLayout, type Layout } from "../rooms/grid.ts";
import { PRIVATE_ROOM_ID, cardFace } from "../rooms/model.ts";
import { RoomsMap } from "../rooms/RoomsMap.tsx";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { useRooms } from "../rooms/store.ts";
import { AddressPill } from "../viewers/AddressPill.tsx";
import { FileViewer } from "../viewers/FileViewer.tsx";
import { AskToast, InboxPanel } from "../viewers/Inbox.tsx";
import { LiveStreamViewer } from "../viewers/LiveStreamViewer.tsx";
import { applyTheme, readTheme, type Theme } from "./theme.ts";

const LIVE: Record<LiveStatus, { readonly dot: DotState; readonly text: string }> = {
  connecting: { dot: "unknown", text: "Connecting" },
  open: { dot: "online", text: "Live" },
  closed: { dot: "offline", text: "Offline" },
};

const THEME_OPTIONS = [
  { value: "system", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: Theme; label: string }[];

/** Card kinds that hold a file, so their panel shows the upload viewer. */
const FILE_KINDS = new Set(["file", "site"]);
const CLOCK_MS = 30_000;

/**
 * The `ui_layout` body lives in this browser until the OpRegistry has a layout op. Limit: the arrangement does
 * not follow the owner to another device. Revisit when the kernel stores `ui_layout`.
 */
const layoutKey = (demo: boolean) => (demo ? "kitshn-layout-demo" : "kitshn-layout");
function readLayout(demo: boolean): Layout {
  try {
    const stored = localStorage.getItem(layoutKey(demo));
    return stored === null ? EMPTY_LAYOUT : decodeLayout(JSON.parse(stored));
  } catch {
    return EMPTY_LAYOUT;
  }
}

function graphOf(input: Parameters<typeof buildGraph>[0]): Graph | GraphError {
  try {
    return buildGraph(input);
  } catch (error) {
    if (error instanceof GraphError) return error;
    throw error;
  }
}

export function App({ demo, source }: { readonly demo: boolean; readonly source: RoomsSource }) {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [layout, setLayout] = useState<Layout>(() => readLayout(demo));
  const [search, setSearch] = useState("");
  const [asks, setAsks] = useState<readonly AskView[]>([]);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [askToast, setAskToast] = useState<AskView | null>(null);
  const [openCard, setOpenCard] = useState<CardId | null>(null);
  const now = useNow(CLOCK_MS);

  const loadInbox = async (announce: string | null) => {
    try {
      const list = await source.inbox();
      setAsks(list);
      if (announce !== null) setAskToast(list.find((ask) => ask.id === announce) ?? null);
    } catch (error) {
      store.setNotice(`Could not load the Inbox: ${String(error)}`);
    }
  };
  const onEvent = (event: LiveEvent) => {
    if (event.type === "ask.created") void loadInbox(event.askId);
    if (event.type === "ask.answered") void loadInbox(null);
  };
  const store = useRooms(source, onEvent);

  useEffect(() => {
    void loadInbox(null);
    // Loads once per source; later changes arrive as live events.
  }, [source]);

  useEffect(() => {
    try {
      localStorage.setItem(layoutKey(demo), JSON.stringify(layout));
    } catch {
      // A full or blocked storage only loses the arrangement, which is visual.
    }
  }, [demo, layout]);

  const snapshot = store.snapshot;
  const graph = snapshot === null ? null : graphOf(snapshot.graph);
  const status = demo ? { dot: "unknown" as const, text: "Demo" } : LIVE[store.live];
  const ready = graph === null || graph instanceof GraphError ? null : graph;
  const card = openCard === null ? undefined : ready?.cards.get(openCard);

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">kitshn</span>
        <span className="live">
          <Dot state={status.dot} label={status.text} />
          <span aria-hidden="true">{status.text}</span>
        </span>
        {snapshot?.paused && <Tag tone="warning">PAUSED</Tag>}
        <input
          className="field top-search"
          type="search"
          aria-label="Search cards"
          placeholder="Search cards…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <span className="grow" />
        <Button size="sm" pressed={inboxOpen} onClick={() => setInboxOpen(!inboxOpen)}>
          Inbox <span className="badge">{asks.length}</span>
        </Button>
        <Tooltip content="Undo your last change on the map.">
          <Button size="sm" disabled={!store.canUndo} onClick={store.undo}>
            Undo
          </Button>
        </Tooltip>
        <Tooltip content="Pause stops every change until you resume.">
          <Button
            size="sm"
            pressed={snapshot?.paused ?? false}
            disabled={snapshot === null}
            onClick={() => void store.run("pause.set", { paused: !snapshot?.paused })}
          >
            {snapshot?.paused ? "Resume" : "Pause"}
          </Button>
        </Tooltip>
        <Segmented
          label="Theme"
          options={THEME_OPTIONS}
          value={theme}
          onChange={(next) => {
            applyTheme(next);
            setTheme(next);
          }}
        />
        <a className="btn sm" href={demo ? "?" : "?demo=1"} aria-pressed={demo}>
          Demo
        </a>
      </header>

      {store.load.status === "failed" ? (
        <main className="map dots map-message">
          <p>Could not load the map: {store.load.message}</p>
          <Button onClick={() => void store.reload()}>Retry</Button>
        </main>
      ) : graph instanceof GraphError ? (
        <main className="map dots map-message">
          <p>The map data is broken: {graph.message}</p>
        </main>
      ) : snapshot === null || ready === null ? (
        <main className="map dots map-message">
          <p className="label">Loading the map…</p>
        </main>
      ) : (
        <main className="stage">
          <RoomsMap
            graph={ready}
            snapshot={snapshot}
            layout={layout}
            onLayout={setLayout}
            search={search}
            now={now}
            store={store}
            rename={source.rename}
            onOpenCard={setOpenCard}
          />
          {inboxOpen && <InboxPanel asks={asks} source={source.asks} onClose={() => setInboxOpen(false)} />}
          {card && (
            <CardPanel
              card={card}
              graph={ready}
              snapshot={snapshot}
              now={now}
              store={store}
              source={source}
              onClose={() => setOpenCard(null)}
            />
          )}
        </main>
      )}

      {askToast && !inboxOpen && (
        <AskToast
          ask={askToast}
          onOpen={() => {
            setAskToast(null);
            setInboxOpen(true);
          }}
          onDismiss={() => setAskToast(null)}
        />
      )}
      {store.notice !== null && (
        <ToastRegion>
          <Toast onDismiss={() => store.setNotice(null)}>{store.notice}</Toast>
        </ToastRegion>
      )}
    </div>
  );
}

interface CardPanelProps {
  readonly card: Card;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly store: ReturnType<typeof useRooms>;
  readonly source: RoomsSource;
  readonly onClose: () => void;
}

/** One card: its address, its Room, its Access Matrix, its live logs and, for files, the upload viewer. */
function CardPanel({ card, graph, snapshot, now, store, source, onClose }: CardPanelProps) {
  const face = cardFace(card);
  const logs = source.logs(card.id);
  const upload = source.upload;
  const roomLabel = (room: Room) =>
    room.parentRoomId === null
      ? room.name
      : `${graph.rooms.get(room.parentRoomId)?.name ?? "?"} / ${room.name}`;
  return (
    <OverlayPanel heading={face.title} onClose={onClose}>
      <div className="card-panel">
        <div className="card-panel-row">
          <Tag>{card.kind}</Tag>
          <Dot state={face.status} />
          <span className="muted">{face.status}</span>
          {card.roomId === PRIVATE_ROOM_ID && <Tag tone="stone">PRIVATE</Tag>}
        </div>
        {face.address !== null && <AddressPill address={face.address} status={face.status} />}
        <div className="label">Room</div>
        <div className="move-to" role="group" aria-label="Move to">
          {[...graph.rooms.values()].map((room) => (
            <Button
              key={room.id}
              size="sm"
              pressed={room.id === card.roomId}
              onClick={() => {
                if (room.id !== card.roomId)
                  void store.run("card.move", { cardId: card.id, toRoomId: room.id });
              }}
            >
              {roomLabel(room)}
            </Button>
          ))}
        </div>
        <AccessMatrix
          key={card.id}
          graph={graph}
          snapshot={snapshot}
          target={cardTarget(card.id)}
          now={now}
          runCall={store.runCall}
          dropTier={null}
          highlightMember={null}
          onClose={onClose}
        />
        {logs && <LiveStreamViewer key={card.id} source={logs} label={`Logs of ${face.title}`} />}
        {FILE_KINDS.has(card.kind) && (
          <FileViewer onUpload={upload ? (file) => upload(card.id, file) : null} />
        )}
      </div>
    </OverlayPanel>
  );
}
