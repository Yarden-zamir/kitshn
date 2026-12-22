// One machine (a `place` card), as the Machines panel and the card panel of a `place` card both show it: its live
// connection, daemon version and OS, the Member sets that hold it, the plugins its daemon loaded, the cards that run
// on it, and Connect again and Remove. The admin routes behind it answer an admin only.
import type { Card, CardId, Graph, OpName, OpResult, RoomId } from "@kitshn/core/client";
import { ConnectionDetails, useConnection } from "./Connection.tsx";
import { useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import type { StatsRead } from "../lib/passive.ts";
import { Button } from "../primitives/Button.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { usePlacementWarning } from "../rooms/placement.ts";
import { CardChip, EntityText, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { PlaceStats } from "../viewers/PlaceStats.tsx";
import { useHold } from "../lib/reload.ts";
import { Loaded, useLoad, type Load } from "./load.tsx";
import { type Machine, type MachinePluginsInfo, type PanelsSource, type PluginsList } from "./source.ts";

/** Deletes the `place` card of a machine (`card.delete`). */
export type RemoveMachine = (placeId: CardId) => Promise<OpResult<OpName>>;

/** The cards configured on a machine (`placeId`). */
export const hostedCards = (graph: Graph | undefined, placeId: CardId): Card[] =>
  graph === undefined ? [] : [...graph.cards.values()].filter((card) => card.placeId === placeId);

/** The plugins entry of one machine in a `plugins.list` read. */
export const pluginsOf = (
  plugins: Load<PluginsList>,
  placeId: CardId,
): Load<MachinePluginsInfo | undefined> =>
  plugins.status === "ready"
    ? { status: "ready", data: plugins.data.machines.find((each) => each.placeId === placeId) }
    : plugins;

export interface MachineDetailProps {
  readonly source: PanelsSource;
  readonly machine: Machine;
  /** How `place.stats` reads (`statsRead`). */
  readonly statsRead: StatsRead;
  /** The plugins that the daemon of this machine loaded, from `plugins.list`. */
  readonly plugins: Load<MachinePluginsInfo | undefined>;
  readonly graph?: Graph | undefined;
  readonly nav?: EntityNav | undefined;
  /** Offers Remove when given. */
  readonly onRemove?: RemoveMachine | undefined;
  /** Offers Connect again when given. */
  readonly onConnectAgain?: (() => void) | undefined;
}

type Confirm =
  | { readonly status: "idle" | "remove" | "sending" }
  | { readonly status: "failed"; readonly message: string };

export function MachineDetail({
  source,
  machine,
  statsRead,
  plugins,
  graph,
  nav,
  onRemove,
  onConnectAgain,
}: MachineDetailProps) {
  const [confirm, setConfirm] = useState<Confirm>({ status: "idle" });
  useHold(confirm.status === "sending");
  const room = graph?.rooms.get(machine.roomId as RoomId);
  const hosted = hostedCards(graph, machine.id);
  const remove = async (run: RemoveMachine) => {
    setConfirm({ status: "sending" });
    const notice = resultNotice(await run(machine.id));
    setConfirm(notice === null ? { status: "idle" } : { status: "failed", message: notice });
  };
  const detail = useConnection(machine.id);
  const online = detail ? detail.info.agent === "connected" : machine.online;
  const status = detail?.dot ?? (online ? "unknown" : "offline");
  return (
    <div className="machine-detail" role="group" aria-label={`Machine ${machine.name}`}>
      <div className="ops-row">
        {!detail && (
          <>
            <Dot state={status} label={status} />
            <strong>{online ? "Agent connected" : "Agent disconnected"}</strong>
          </>
        )}
        {machine.version !== null && <Tag>daemon {machine.version}</Tag>}
        {machine.os !== null && <Tag tone="stone">{machine.os}</Tag>}
        <span className="grow" />
        {room && <RoomChip room={room} nav={nav} />}
      </div>

      <ConnectionDetails id={machine.id} />
      {online && (
        <PlaceStats placeId={machine.id} name={machine.name} stats={source.stats} read={statsRead} />
      )}

      <section className="machine-section" aria-label={`Sets of ${machine.name} section`}>
        <span className="label">Sets</span>
        <MachineSets machine={machine} />
      </section>

      <section className="machine-section" aria-label={`Plugins of ${machine.name} section`}>
        <span className="label">Plugins</span>
        <MachinePlugins plugins={plugins} online={online} />
      </section>

      <HostedCards name={machine.name} cards={hosted} nav={nav} />

      {confirm.status !== "remove" && (
        <div className="ops-row machine-actions">
          {onConnectAgain && (
            <Button size="sm" onClick={onConnectAgain}>
              Connect again…
            </Button>
          )}
          {onRemove && (
            <Button
              size="sm"
              variant="danger"
              disabled={confirm.status === "sending" || hosted.length > 0}
              onClick={() => setConfirm({ status: "remove" })}
            >
              Remove…
            </Button>
          )}
          {onRemove && hosted.length > 0 && (
            <span className="muted ops-meta">Move or delete its cards to remove it.</span>
          )}
        </div>
      )}
      {confirm.status === "remove" && onRemove && (
        <div className="ops-row machine-confirm">
          <span>
            Remove {machine.name} from the map? Run kitshn service uninstall on the machine to remove its
            services. Local data and credentials remain.
          </span>
          <Button size="sm" variant="danger" onClick={() => void remove(onRemove)}>
            Remove machine
          </Button>
          <Button size="sm" onClick={() => setConfirm({ status: "idle" })}>
            Cancel
          </Button>
        </div>
      )}
      {confirm.status === "failed" && (
        <p className="panel-note" role="alert">
          <EntityText text={confirm.message} graph={graph ?? null} nav={nav} />
        </p>
      )}
    </div>
  );
}

/** The protocol, the counts of plugins and ops, and a tag per plugin. */
function MachinePlugins({
  plugins,
  online,
}: {
  readonly plugins: Load<MachinePluginsInfo | undefined>;
  readonly online: boolean;
}) {
  if (plugins.status === "loading") return <span className="muted ops-meta">Loading the plugins…</span>;
  if (plugins.status === "failed")
    return <span className="muted ops-meta">Could not load the plugins: {plugins.message}</span>;
  const info = plugins.data;
  if (info === undefined || info.plugins.length === 0)
    return (
      <span className="muted ops-meta">
        {online ? "The daemon loaded no plugin." : "Offline: the daemon reports no plugin."}
      </span>
    );
  const ops = info.plugins.reduce((sum, plugin) => sum + plugin.ops.length, 0);
  return (
    <div className="ops-row" role="list" aria-label="Loaded plugins">
      <span className="muted ops-meta">
        {info.plugins.length} {info.plugins.length === 1 ? "plugin" : "plugins"} · {ops}{" "}
        {ops === 1 ? "op" : "ops"}
      </span>
      {info.plugins.map((plugin) => (
        <span key={plugin.name} role="listitem" className="machine-fact">
          <Tag tone={plugin.scope === "external" ? "violet" : "plain"}>
            {plugin.presentation?.label ?? plugin.name}
          </Tag>
        </span>
      ))}
    </div>
  );
}

/**
 * The Member sets that hold a machine, read-only: the automated sets follow what its daemon reports, and an owner
 * changes a set of their own in the Who panel. A deploy and an event handler pick machines by these sets.
 */
function MachineSets({ machine }: { readonly machine: Machine }) {
  return (
    <div className="ops-row machine-sets" role="list" aria-label={`Sets of ${machine.name}`}>
      {machine.sets.map((each) => (
        <span key={each} role="listitem" className="machine-set">
          <Tag tone="plain">{each}</Tag>
        </span>
      ))}
      {machine.sets.length === 0 && <span className="muted ops-meta">In no set yet.</span>}
    </div>
  );
}

export interface PlaceDetailProps {
  readonly source: PanelsSource;
  readonly place: Card;
  readonly graph: Graph;
  readonly nav?: EntityNav | undefined;
  /** Whether the viewer is an admin: only an admin reads the machine routes. */
  readonly admin: boolean;
  /** How `place.stats` reads (`statsRead`). */
  readonly statsRead: StatsRead;
  readonly onRemove?: RemoveMachine | undefined;
  readonly onConnectAgain?: (() => void) | undefined;
}

/** The machine part of the card panel of a `place` card. A viewer who is no admin sees the cards on it only. */
export function PlaceDetail(props: PlaceDetailProps) {
  return props.admin ? (
    <AdminPlaceDetail {...props} />
  ) : (
    <>
      <ConnectionDetails id={props.place.id} />
      {/* `place.stats` needs only `view`, so a viewer who is no admin sees the metrics too. */}
      <PlaceStats
        placeId={props.place.id}
        name={cardFace(props.place).title}
        stats={props.source.stats}
        read={props.statsRead}
      />
      <HostedOnly graph={props.graph} place={props.place} nav={props.nav} />
      {props.onConnectAgain && (
        <div className="ops-row machine-actions">
          <Button size="sm" onClick={props.onConnectAgain}>
            Connect again…
          </Button>
        </div>
      )}
    </>
  );
}

function AdminPlaceDetail(props: PlaceDetailProps) {
  const { source, place, graph, nav, onRemove, onConnectAgain, statsRead } = props;
  const { state, reload } = useLoad(source.machines);
  const plugins = useLoad(source.plugins).state;
  return (
    <Loaded state={state} what="the machine" onRetry={reload}>
      {(machines) => {
        const machine = machines.find((each) => each.id === place.id);
        return machine ? (
          <MachineDetail
            source={source}
            machine={machine}
            statsRead={statsRead}
            plugins={pluginsOf(plugins, machine.id)}
            graph={graph}
            nav={nav}
            onRemove={onRemove}
            onConnectAgain={onConnectAgain}
          />
        ) : (
          <HostedOnly graph={graph} place={place} nav={nav} />
        );
      }}
    </Loaded>
  );
}

function HostedOnly({
  graph,
  place,
  nav,
}: {
  readonly graph: Graph;
  readonly place: Card;
  readonly nav?: EntityNav | undefined;
}) {
  return <HostedCards name={cardFace(place).title} cards={hostedCards(graph, place.id)} nav={nav} />;
}

function ConfiguredCard({ card, nav }: { card: Card; nav: EntityNav | undefined }) {
  const warning = usePlacementWarning(card);
  return (
    <span>
      <CardChip card={card} nav={nav} />
      {warning && <> · {warning}</>}
    </span>
  );
}
function HostedCards({
  name,
  cards,
  nav,
}: {
  readonly name: string;
  readonly cards: readonly Card[];
  readonly nav?: EntityNav | undefined;
}) {
  return (
    <section className="machine-section" aria-label={`Cards configured on ${name}`}>
      <span className="label">Cards configured here · {cards.length}</span>
      {cards.length === 0 ? (
        <span className="muted ops-meta">No cards configured here.</span>
      ) : (
        <div className="ops-row">
          {cards.map((card) => (
            <ConfiguredCard key={card.id} card={card} nav={nav} />
          ))}
        </div>
      )}
    </section>
  );
}
