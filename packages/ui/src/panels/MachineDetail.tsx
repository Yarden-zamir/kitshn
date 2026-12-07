// One machine (a `place` card), as the Machines panel and the card panel of a `place` card both show it: its live
// connection, daemon version and OS, its labels (`place.set_labels`), the plugins its daemon loaded, the cards that run
// on it, and Reset key (K-1706) and Remove. The admin routes behind it answer an admin only.
import type { Card, CardId, Graph, OpName, OpResult, RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, EntityText, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { cardFace } from "../rooms/face.ts";
import { PlaceStats } from "../viewers/PlaceStats.tsx";
import { Loaded, messageOf, useLoad, when, type Load } from "./load.tsx";
import {
  MACHINE_LABEL,
  type Machine,
  type MachinePluginsInfo,
  type PanelsSource,
  type PluginsList,
  type RekeyCode,
} from "./source.ts";

/** Deletes the `place` card of a machine (`card.delete`). */
export type RemoveMachine = (placeId: CardId) => Promise<OpResult<OpName>>;

/** The cards that run on a machine (`placeId`). */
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
  /** Whether `place.stats` reads on open (`canRunPassive`). */
  readonly passiveStats: boolean;
  /** The plugins that the daemon of this machine loaded, from `plugins.list`. */
  readonly plugins: Load<MachinePluginsInfo | undefined>;
  readonly graph?: Graph | undefined;
  readonly nav?: EntityNav | undefined;
  /** The machine changed (its labels): read it again. */
  readonly onChanged: () => void;
  /** Offers Remove when given. */
  readonly onRemove?: RemoveMachine | undefined;
}

type Confirm =
  | { readonly status: "idle" | "reset" | "remove" | "sending" }
  | { readonly status: "shown"; readonly rekey: RekeyCode }
  | { readonly status: "failed"; readonly message: string };

export function MachineDetail({
  source,
  machine,
  passiveStats,
  plugins,
  graph,
  nav,
  onChanged,
  onRemove,
}: MachineDetailProps) {
  const [confirm, setConfirm] = useState<Confirm>({ status: "idle" });
  const room = graph?.rooms.get(machine.roomId as RoomId);
  const hosted = hostedCards(graph, machine.id);
  const resetKey = async () => {
    setConfirm({ status: "sending" });
    try {
      setConfirm({ status: "shown", rekey: await source.resetKey(machine.id) });
    } catch (error) {
      setConfirm({ status: "failed", message: `Could not reset the key: ${messageOf(error)}` });
    }
  };
  const remove = async (run: RemoveMachine) => {
    setConfirm({ status: "sending" });
    const notice = resultNotice(await run(machine.id));
    setConfirm(notice === null ? { status: "idle" } : { status: "failed", message: notice });
  };
  const status = machine.online ? "online" : "offline";
  return (
    <div className="machine-detail" role="group" aria-label={`Machine ${machine.name}`}>
      <div className="ops-row">
        <Dot state={status} label={status} />
        <strong>{machine.online ? "Online" : "Offline"}</strong>
        {machine.version !== null && <Tag>daemon {machine.version}</Tag>}
        {machine.os !== null && <Tag tone="stone">{machine.os}</Tag>}
        <span className="grow" />
        {room && <RoomChip room={room} nav={nav} />}
      </div>

      {machine.online && (
        <PlaceStats placeId={machine.id} name={machine.name} stats={source.stats} passive={passiveStats} />
      )}

      <section className="machine-section" aria-label={`Labels of ${machine.name} section`}>
        <span className="label">Labels</span>
        <MachineLabels source={source} machine={machine} onChanged={onChanged} />
      </section>

      <section className="machine-section" aria-label={`Plugins of ${machine.name} section`}>
        <span className="label">Plugins</span>
        <MachinePlugins plugins={plugins} online={machine.online} />
      </section>

      <HostedCards name={machine.name} cards={hosted} nav={nav} />

      {(confirm.status === "idle" || confirm.status === "sending" || confirm.status === "failed") && (
        <div className="ops-row machine-actions">
          <Button
            size="sm"
            variant="danger"
            disabled={confirm.status === "sending"}
            onClick={() => setConfirm({ status: "reset" })}
          >
            Reset key…
          </Button>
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
      {confirm.status === "reset" && (
        <div className="ops-row machine-confirm">
          <span>Forget the key of {machine.name} and close its connection now?</span>
          <Button size="sm" variant="danger" onClick={() => void resetKey()}>
            Reset key
          </Button>
          <Button size="sm" onClick={() => setConfirm({ status: "idle" })}>
            Cancel
          </Button>
        </div>
      )}
      {confirm.status === "remove" && onRemove && (
        <div className="ops-row machine-confirm">
          <span>Remove {machine.name} from kitshn? Its daemon can no longer connect.</span>
          <Button size="sm" variant="danger" onClick={() => void remove(onRemove)}>
            Remove machine
          </Button>
          <Button size="sm" onClick={() => setConfirm({ status: "idle" })}>
            Cancel
          </Button>
        </div>
      )}
      {confirm.status === "shown" && (
        <div className="ops-panel">
          <p className="ops-meta">
            The connection of {machine.name} is closed until it rekeys. Run this on the machine. It shows only
            once and works until {when(confirm.rekey.expiresAt)}.
          </p>
          <pre className="mono ops-secret" aria-label={`Rekey command of ${machine.name}`}>
            {confirm.rekey.command}
          </pre>
          <div className="ops-row">
            <CopyButton text={confirm.rekey.command} label="Copy the rekey command" />
            <Button size="sm" onClick={() => setConfirm({ status: "idle" })}>
              Done
            </Button>
          </div>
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
          <Tag tone={plugin.scope === "external" ? "violet" : "plain"}>{plugin.name}</Tag>
        </span>
      ))}
    </div>
  );
}

type LabelEdit =
  { readonly status: "idle" | "sending" } | { readonly status: "failed"; readonly message: string };

/** The manual labels of a machine as removable tags, its OS facts as read-only tags, and an input to add one. */
function MachineLabels({
  source,
  machine,
  onChanged,
}: {
  readonly source: PanelsSource;
  readonly machine: Machine;
  readonly onChanged: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [edit, setEdit] = useState<LabelEdit>({ status: "idle" });
  const label = draft.trim().toLowerCase();
  const invalid = label !== "" && !MACHINE_LABEL.test(label);
  const sending = edit.status === "sending";
  /** Answers whether the save went through. */
  const save = async (labels: readonly string[]): Promise<boolean> => {
    setEdit({ status: "sending" });
    try {
      await source.setMachineLabels(machine.id, labels);
      setEdit({ status: "idle" });
      onChanged();
      return true;
    } catch (error) {
      setEdit({ status: "failed", message: messageOf(error) });
      return false;
    }
  };
  const add = () => {
    if (label === "" || invalid) return;
    if (machine.labels.includes(label)) {
      setDraft("");
      return;
    }
    // Only an add clears the input: a remove keeps a label that is half typed, and a failed add keeps it to retry.
    void save([...machine.labels, label]).then((saved) => saved && setDraft(""));
  };
  return (
    <div className="ops-panel machine-labels">
      <div className="ops-row" role="list" aria-label={`Labels of ${machine.name}`}>
        {machine.labels.map((each) => (
          <span key={each} role="listitem" className="tag plain machine-label">
            {each}
            <button
              type="button"
              aria-label={`Remove label ${each}`}
              disabled={sending}
              onClick={() => void save(machine.labels.filter((other) => other !== each))}
            >
              ×
            </button>
          </span>
        ))}
        {machine.factLabels.map((each) => (
          <span key={each} role="listitem" className="machine-fact">
            <Tag tone="stone">{each}</Tag>
          </span>
        ))}
        {machine.labels.length === 0 && machine.factLabels.length === 0 && (
          <span className="muted ops-meta">No labels yet.</span>
        )}
      </div>
      <form
        className="ops-row"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <input
          className="field grow mono"
          aria-label={`New label for ${machine.name}`}
          placeholder="deploy"
          maxLength={40}
          value={draft}
          aria-invalid={invalid ? true : undefined}
          disabled={sending}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button size="sm" type="submit" disabled={sending || label === "" || invalid}>
          + Add label
        </Button>
      </form>
      {invalid && (
        <p className="panel-note" role="alert">
          Use lowercase letters, digits and . _ : - only, starting with a letter or digit.
        </p>
      )}
      {edit.status === "failed" && (
        <p className="panel-note" role="alert">
          Could not save the labels: {edit.message}
        </p>
      )}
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
  /** Whether `place.stats` reads on open (`canRunPassive`). */
  readonly passiveStats: boolean;
  readonly onRemove?: RemoveMachine | undefined;
}

/** The machine part of the card panel of a `place` card. A viewer who is no admin sees the cards on it only. */
export function PlaceDetail(props: PlaceDetailProps) {
  return props.admin ? (
    <AdminPlaceDetail {...props} />
  ) : (
    <>
      {/* `place.stats` needs only `view`, so a viewer who is no admin sees the metrics too. */}
      <PlaceStats
        placeId={props.place.id}
        name={cardFace(props.place).title}
        stats={props.source.stats}
        passive={props.passiveStats}
      />
      <HostedOnly graph={props.graph} place={props.place} nav={props.nav} />
    </>
  );
}

function AdminPlaceDetail({ source, place, graph, nav, onRemove, passiveStats }: PlaceDetailProps) {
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
            passiveStats={passiveStats}
            plugins={pluginsOf(plugins, machine.id)}
            graph={graph}
            nav={nav}
            onChanged={reload}
            onRemove={onRemove}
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

/** The cards that run on a machine, as chips that open each card. */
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
    <section className="machine-section" aria-label={`Cards on ${name}`}>
      <span className="label">Cards on this machine · {cards.length}</span>
      {cards.length === 0 ? (
        <span className="muted ops-meta">No card runs here yet.</span>
      ) : (
        <div className="ops-row">
          {cards.map((card) => (
            <CardChip key={card.id} card={card} nav={nav} />
          ))}
        </div>
      )}
    </section>
  );
}
