// Machines (admin): the `place` cards with their daemon LED, version and cards, `+ Add machine` (JoinDialog.tsx, which
// the app owns), and per machine its details (MachineDetail.tsx): labels, plugins, cards, Connect again and Remove.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import { useConnection, useConnections } from "./Connection.tsx";
import { useState } from "react";
import type { StatsRead } from "../lib/passive.ts";
import { Button } from "../primitives/Button.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { Loaded, useLoad, type Load } from "./load.tsx";
import { MachineDetail, hostedCards, pluginsOf, type RemoveMachine } from "./MachineDetail.tsx";
import type { Machine, PanelsSource, PluginsList } from "./source.ts";

export interface MachinesPanelProps {
  readonly source: PanelsSource;
  /** `+ Add machine`: opens the join dialog. */
  readonly onAdd: () => void;
  readonly graph?: Graph;
  readonly nav?: EntityNav;
  /** Offers Remove on each machine when given. */
  readonly onRemove?: RemoveMachine;
  /** Offers Connect again on a machine when it answers. */
  readonly onConnectAgain?: (placeId: CardId) => (() => void) | undefined;
  /** How `place.stats` of a machine reads when its details open (`statsRead`). */
  readonly statsRead: (placeId: CardId) => StatsRead;
  readonly onClose: () => void;
}

export function MachinesPanel({
  source,
  onAdd,
  graph,
  nav,
  onRemove,
  onConnectAgain,
  statsRead,
  onClose,
}: MachinesPanelProps) {
  const connection = useConnections();
  const { state, reload } = useLoad(source.machines);
  const plugins = useLoad(source.plugins).state;
  return (
    <OverlayPanel heading="Machines" onClose={onClose}>
      <div className="ops-panel">
        <div className="ops-row">
          <span className="grow muted ops-meta">
            {state.status === "ready" &&
              `${
                state.data.filter((machine) => {
                  const info = connection(machine.id)?.info;
                  return info ? info.agent === "connected" : machine.online;
                }).length
              } of ${state.data.length} agents connected`}
          </span>
          <Button size="sm" variant="primary" onClick={onAdd}>
            + Add machine
          </Button>
        </div>
        <Loaded state={state} what="the machines" onRetry={reload}>
          {(machines) =>
            machines.length === 0 ? (
              <p className="muted">No machine has joined yet.</p>
            ) : (
              <ul className="ops-list" aria-label="Machines">
                {machines.map((machine) => (
                  <MachineItem
                    key={machine.id}
                    source={source}
                    machine={machine}
                    plugins={plugins}
                    graph={graph}
                    statsRead={statsRead(machine.id)}
                    nav={nav}
                    onConnectAgain={onConnectAgain?.(machine.id)}
                    onRemove={
                      onRemove &&
                      (async (placeId: CardId) => {
                        const result = await onRemove(placeId);
                        if (result.ok) reload();
                        return result;
                      })
                    }
                  />
                ))}
              </ul>
            )
          }
        </Loaded>
      </div>
    </OverlayPanel>
  );
}

/** One machine: a summary row, and its details behind a toggle so a long list stays compact. */
function MachineItem({
  source,
  machine,
  plugins,
  graph,
  statsRead,
  nav,
  onRemove,
  onConnectAgain,
}: {
  readonly source: PanelsSource;
  readonly machine: Machine;
  readonly plugins: Load<PluginsList>;
  readonly graph: Graph | undefined;
  readonly statsRead: StatsRead;
  readonly nav: EntityNav | undefined;
  readonly onRemove: RemoveMachine | undefined;
  readonly onConnectAgain: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const card = graph?.cards.get(machine.id);
  const room = graph?.rooms.get(machine.roomId as RoomId);
  const hosted = hostedCards(graph, machine.id).length;
  const detail = useConnection(machine.id);
  const status = detail?.label ?? (machine.online ? "Agent connected" : "Agent disconnected");
  return (
    <li className="ops-item ops-item-wide" aria-label={machine.name}>
      <div className="ops-row">
        <Dot state={detail?.dot ?? (machine.online ? "unknown" : "offline")} label={status} />
        <div className="ops-item-main">
          {card ? <CardChip card={card} nav={nav} /> : <strong className="clip">{machine.name}</strong>}
          <span className="muted ops-meta">
            {status} · {hosted === 1 ? "1 card" : `${hosted} cards`} ·{" "}
            {room ? <RoomChip room={room} nav={nav} /> : `Room ${machine.roomId}`}
          </span>
        </div>
        {machine.version !== null && <Tag>{machine.version}</Tag>}
        <Button
          size="sm"
          aria-expanded={open}
          aria-label={`Details of ${machine.name}`}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide ▴" : "Details ▾"}
        </Button>
      </div>
      {open && (
        <MachineDetail
          source={source}
          machine={machine}
          statsRead={statsRead}
          plugins={pluginsOf(plugins, machine.id)}
          graph={graph}
          nav={nav}
          onConnectAgain={onConnectAgain}
          onRemove={onRemove}
        />
      )}
    </li>
  );
}
