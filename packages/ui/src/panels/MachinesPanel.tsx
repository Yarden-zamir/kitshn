// Machines (admin): the `place` cards with their daemon LED, version and cards, `+ Add machine`, which mints a join token
// that shows once, and per machine its details (MachineDetail.tsx): labels, plugins, cards, Reset key and Remove.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Field } from "../primitives/Field.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { Loaded, messageOf, useLoad, when, type Load } from "./load.tsx";
import { MachineDetail, hostedCards, pluginsOf, type RemoveMachine } from "./MachineDetail.tsx";
import {
  joinCommand,
  windowsJoinCommand,
  type JoinToken,
  type Machine,
  type PanelsSource,
  type PluginsList,
} from "./source.ts";

export interface MachinesPanelProps {
  readonly source: PanelsSource;
  /** The kitshn origin that the join command names. */
  readonly origin: string;
  readonly graph?: Graph;
  readonly nav?: EntityNav;
  /** Offers Remove on each machine when given. */
  readonly onRemove?: RemoveMachine;
  readonly onClose: () => void;
}

export function MachinesPanel({ source, origin, graph, nav, onRemove, onClose }: MachinesPanelProps) {
  const { state, reload } = useLoad(source.machines);
  const plugins = useLoad(source.plugins).state;
  const [adding, setAdding] = useState(false);
  return (
    <OverlayPanel heading="Machines" onClose={onClose}>
      <div className="ops-panel">
        <div className="ops-row">
          <span className="grow muted ops-meta">
            {state.status === "ready" &&
              `${state.data.filter((machine) => machine.online).length} of ${state.data.length} online`}
          </span>
          <Button size="sm" variant="primary" onClick={() => setAdding(true)}>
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
                    nav={nav}
                    onRemove={
                      onRemove &&
                      (async (placeId: CardId) => {
                        const result = await onRemove(placeId);
                        if (result.ok) reload();
                        return result;
                      })
                    }
                    onChanged={reload}
                  />
                ))}
              </ul>
            )
          }
        </Loaded>
      </div>
      {adding && <JoinDialog source={source} origin={origin} onClose={() => setAdding(false)} />}
    </OverlayPanel>
  );
}

/** One machine: a summary row, and its details behind a toggle so a long list stays compact. */
function MachineItem({
  source,
  machine,
  plugins,
  graph,
  nav,
  onRemove,
  onChanged,
}: {
  readonly source: PanelsSource;
  readonly machine: Machine;
  readonly plugins: Load<PluginsList>;
  readonly graph: Graph | undefined;
  readonly nav: EntityNav | undefined;
  readonly onRemove: RemoveMachine | undefined;
  readonly onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const card = graph?.cards.get(machine.id);
  const room = graph?.rooms.get(machine.roomId as RoomId);
  const hosted = hostedCards(graph, machine.id).length;
  const status = machine.online ? "online" : "offline";
  return (
    <li className="ops-item ops-item-wide" aria-label={machine.name}>
      <div className="ops-row">
        <Dot state={status} label={status} />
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
          plugins={pluginsOf(plugins, machine.id)}
          graph={graph}
          nav={nav}
          onChanged={onChanged}
          onRemove={onRemove}
        />
      )}
    </li>
  );
}

type Join =
  | { readonly status: "form"; readonly error: string | null }
  | { readonly status: "sending" }
  | { readonly status: "shown"; readonly token: JoinToken };

type JoinOs = "unix" | "windows";

const JOIN_OS_OPTIONS: readonly SegmentedOption<JoinOs>[] = [
  { value: "unix", label: "Linux / macOS" },
  { value: "windows", label: "Windows" },
];

const JOIN_COMMAND: Record<JoinOs, (origin: string, token: string) => string> = {
  unix: joinCommand,
  windows: windowsJoinCommand,
};

/**
 * Asks for an optional name, then shows the join command once, for Linux / macOS or for Windows.
 * Closing the dialog drops the token for good.
 */
function JoinDialog({ source, origin, onClose }: MachinesPanelProps) {
  const [name, setName] = useState("");
  const [join, setJoin] = useState<Join>({ status: "form", error: null });
  // The new machine is often the one that opens this dialog, so its OS is the first guess.
  const [os, setOs] = useState<JoinOs>(() => (navigator.userAgent.includes("Windows") ? "windows" : "unix"));
  const mint = async () => {
    setJoin({ status: "sending" });
    const label = name.trim() === "" ? null : name.trim();
    try {
      const token = await source.joinToken(label);
      setJoin({ status: "shown", token });
    } catch (error) {
      setJoin({ status: "form", error: messageOf(error) });
    }
  };
  const command = join.status === "shown" ? JOIN_COMMAND[os](origin, join.token.token) : null;
  return (
    <Dialog
      open
      onClose={onClose}
      heading="Add a machine"
      footer={
        join.status === "shown" ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={join.status === "sending"} onClick={() => void mint()}>
              Make join command
            </Button>
          </>
        )
      }
    >
      {command !== null && join.status === "shown" ? (
        <div className="ops-panel">
          <p>Run this on the new machine. It shows only once and works until {when(join.token.expiresAt)}.</p>
          <div className="ops-row">
            <Segmented
              label="Operating system of the new machine"
              options={JOIN_OS_OPTIONS}
              value={os}
              onChange={setOs}
            />
          </div>
          <pre className="mono ops-secret" aria-label="Join command">
            {command}
          </pre>
          {os === "windows" && (
            <p className="muted ops-meta">
              Use a normal PowerShell window, not one that runs as administrator.
            </p>
          )}
          <div className="ops-row">
            <CopyButton text={command} label="Copy the join command" />
          </div>
        </div>
      ) : (
        <form
          className="ops-panel"
          onSubmit={(event) => {
            event.preventDefault();
            void mint();
          }}
        >
          <Field
            label="Name (optional)"
            value={name}
            maxLength={80}
            placeholder="studio"
            onChange={(event) => setName(event.target.value)}
            error={join.status === "form" ? join.error : null}
          />
        </form>
      )}
    </Dialog>
  );
}
