// Machines (admin): the `place` cards with their daemon LED and version, `+ Add machine`, which mints a join token that
// shows once, and `Reset key` (K-1706), which forgets a machine's key and shows the `kitshn rekey` command once.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Field } from "../primitives/Field.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { CardChip, EntityText, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import { joinCommand, type JoinToken, type Machine, type PanelsSource, type RekeyCode } from "./source.ts";

export interface MachinesPanelProps {
  readonly source: PanelsSource;
  /** The kitshn origin that the join command names. */
  readonly origin: string;
  readonly graph?: Graph;
  readonly nav?: EntityNav;
  readonly onClose: () => void;
}

export function MachinesPanel({ source, origin, graph, nav, onClose }: MachinesPanelProps) {
  const { state, reload } = useLoad(source.machines);
  const [adding, setAdding] = useState(false);
  return (
    <OverlayPanel heading="Machines" onClose={onClose}>
      <div className="ops-panel">
        <div className="ops-row">
          <span className="grow" />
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
                  <MachineItem key={machine.id} source={source} machine={machine} graph={graph} nav={nav} />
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

type Reset =
  | { readonly status: "idle" | "confirm" | "sending" }
  | { readonly status: "shown"; readonly rekey: RekeyCode }
  | { readonly status: "failed"; readonly message: string };

function MachineItem({
  source,
  machine,
  graph,
  nav,
}: {
  readonly source: PanelsSource;
  readonly machine: Machine;
  readonly graph: Graph | undefined;
  readonly nav: EntityNav | undefined;
}) {
  const [reset, setReset] = useState<Reset>({ status: "idle" });
  const card = graph?.cards.get(machine.id as CardId);
  const room = graph?.rooms.get(machine.roomId as RoomId);
  const run = async () => {
    setReset({ status: "sending" });
    try {
      setReset({ status: "shown", rekey: await source.resetKey(machine.id) });
    } catch (error) {
      setReset({ status: "failed", message: messageOf(error) });
    }
  };
  return (
    <li className="ops-item ops-item-wide" aria-label={machine.name}>
      <div className="ops-row">
        <Dot state={machine.online ? "online" : "offline"} label={machine.online ? "online" : "offline"} />
        <div className="ops-item-main">
          {card ? <CardChip card={card} nav={nav} /> : <strong className="clip">{machine.name}</strong>}
          <span className="muted ops-meta">
            {machine.online ? "online" : "offline"} ·{" "}
            {room ? <RoomChip room={room} nav={nav} /> : `Room ${machine.roomId}`}
          </span>
        </div>
        {machine.version !== null && <Tag>{machine.version}</Tag>}
        {reset.status !== "confirm" && reset.status !== "shown" && (
          <Button
            size="sm"
            variant="danger"
            disabled={reset.status === "sending"}
            onClick={() => setReset({ status: "confirm" })}
          >
            Reset key…
          </Button>
        )}
      </div>
      {reset.status === "confirm" && (
        <div className="ops-row">
          <span>Forget the key of {machine.name} and close its connection now?</span>
          <Button size="sm" variant="danger" onClick={() => void run()}>
            Reset key
          </Button>
          <Button size="sm" onClick={() => setReset({ status: "idle" })}>
            Cancel
          </Button>
        </div>
      )}
      {reset.status === "shown" && (
        <div className="ops-panel">
          <p className="ops-meta">
            The connection of {machine.name} is closed until it rekeys. Run this on the machine. It shows only
            once and works until {when(reset.rekey.expiresAt)}.
          </p>
          <pre className="mono ops-secret" aria-label={`Rekey command of ${machine.name}`}>
            {reset.rekey.command}
          </pre>
          <div className="ops-row">
            <CopyButton text={reset.rekey.command} label="Copy the rekey command" />
            <Button size="sm" onClick={() => setReset({ status: "idle" })}>
              Done
            </Button>
          </div>
        </div>
      )}
      {reset.status === "failed" && (
        <p className="panel-note" role="alert">
          Could not reset the key: <EntityText text={reset.message} graph={graph ?? null} nav={nav} />
        </p>
      )}
    </li>
  );
}

type Join =
  | { readonly status: "form"; readonly error: string | null }
  | { readonly status: "sending" }
  | { readonly status: "shown"; readonly token: JoinToken };

/** Asks for an optional name, then shows the join command once. Closing the dialog drops the token for good. */
function JoinDialog({ source, origin, onClose }: MachinesPanelProps) {
  const [name, setName] = useState("");
  const [join, setJoin] = useState<Join>({ status: "form", error: null });
  const mint = async () => {
    setJoin({ status: "sending" });
    try {
      setJoin({ status: "shown", token: await source.joinToken(name.trim() === "" ? null : name.trim()) });
    } catch (error) {
      setJoin({ status: "form", error: messageOf(error) });
    }
  };
  const command = join.status === "shown" ? joinCommand(origin, join.token.token) : null;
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
          <pre className="mono ops-secret" aria-label="Join command">
            {command}
          </pre>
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
