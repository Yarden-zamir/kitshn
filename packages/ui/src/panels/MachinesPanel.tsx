// Machines (admin): the `place` cards with their daemon LED and version, and `+ Add machine`, which mints a join token
// that shows once.
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Field } from "../primitives/Field.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import { joinCommand, type JoinToken, type PanelsSource } from "./source.ts";

export interface MachinesPanelProps {
  readonly source: PanelsSource;
  /** The kitshn origin that the join command names. */
  readonly origin: string;
  readonly onClose: () => void;
}

export function MachinesPanel({ source, origin, onClose }: MachinesPanelProps) {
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
                  <li key={machine.id} className="ops-item" aria-label={machine.name}>
                    <Dot
                      state={machine.online ? "online" : "offline"}
                      label={machine.online ? "online" : "offline"}
                    />
                    <div className="ops-item-main">
                      <strong className="clip">{machine.name}</strong>
                      <span className="muted ops-meta">
                        {machine.online ? "online" : "offline"} · Room {machine.roomId}
                      </span>
                    </div>
                    {machine.version !== null && <Tag>{machine.version}</Tag>}
                  </li>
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
