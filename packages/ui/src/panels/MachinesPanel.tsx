// Machines (admin): the `place` cards with their daemon LED and version, `+ Add machine`, which mints a join token that
// shows once, and `Reset key` (K-1706), which forgets a machine's key and shows the `kitshn rekey` command once.
// Each machine shows its labels: manual ones that an admin edits (`place.set_labels`) and read-only OS facts.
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
import { CardChip, EntityText, RoomChip, type EntityNav } from "../rooms/EntityText.tsx";
import { Loaded, messageOf, useLoad, when } from "./load.tsx";
import {
  MACHINE_LABEL,
  joinCommand,
  windowsJoinCommand,
  type JoinToken,
  type Machine,
  type PanelsSource,
  type RekeyCode,
} from "./source.ts";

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
                  <MachineItem
                    key={machine.id}
                    source={source}
                    machine={machine}
                    graph={graph}
                    nav={nav}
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

type Reset =
  | { readonly status: "idle" | "confirm" | "sending" }
  | { readonly status: "shown"; readonly rekey: RekeyCode }
  | { readonly status: "failed"; readonly message: string };

function MachineItem({
  source,
  machine,
  graph,
  nav,
  onChanged,
}: {
  readonly source: PanelsSource;
  readonly machine: Machine;
  readonly graph: Graph | undefined;
  readonly nav: EntityNav | undefined;
  readonly onChanged: () => void;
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
      <MachineLabels source={source} machine={machine} onChanged={onChanged} />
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
