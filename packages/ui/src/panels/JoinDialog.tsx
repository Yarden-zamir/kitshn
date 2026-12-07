// `+ Add machine` (Machines panel, `+ New` menu, ⌘K): `machine.join` mints a one-time join code for a new machine whose
// place card lands in the chosen Room, then shows the join command once, for Linux / macOS or for Windows.
import type { Graph, OpInput, RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { RoomSwatch } from "../rooms/EntityText.tsx";
import { kernelGate } from "../rooms/impact.ts";
import { PRIVATE_ROOM_ID, mapRooms } from "../rooms/model.ts";
import { roomLabel } from "../rooms/MoveTo.tsx";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { RoomsStore } from "../rooms/store.ts";
import { when } from "./load.tsx";
import { joinCommand, windowsJoinCommand } from "./source.ts";

type Join =
  | { readonly status: "form"; readonly error: string | null }
  | { readonly status: "sending" }
  | { readonly status: "shown"; readonly token: string; readonly expiresAt: number; readonly roomId: RoomId };

type JoinOs = "unix" | "windows";

const JOIN_OS_OPTIONS: readonly SegmentedOption<JoinOs>[] = [
  { value: "unix", label: "Linux / macOS" },
  { value: "windows", label: "Windows" },
];

const JOIN_COMMAND: Record<JoinOs, (origin: string, token: string) => string> = {
  unix: joinCommand,
  windows: windowsJoinCommand,
};

const FORM_ID = "join-machine-form";

/** The input of `machine.join`: Private is no `roomId` (the kernel's default), so it needs `control` on kitshn. */
const joinInput = (name: string, roomId: RoomId): OpInput<"machine.join"> => ({
  ...(name === "" ? {} : { name }),
  ...(roomId === PRIVATE_ROOM_ID ? {} : { roomId }),
});

export interface JoinDialogProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  /** `store.run`, so an Ask, a passkey retry and the demo work as for every other op. */
  readonly run: RoomsStore["run"];
  /** The kitshn origin that the join command names. */
  readonly origin: string;
  readonly onClose: () => void;
}

/** Asks for an optional name and a Room, then shows the join command once. Closing drops the code for good. */
export function JoinDialog({ graph, snapshot, now, run, origin, onClose }: JoinDialogProps) {
  const rooms = mapRooms(graph);
  const gateOpts = { complete: snapshot.admin, pauseMode: snapshot.pauseMode };
  const gateFor = (roomId: RoomId) =>
    kernelGate(graph, snapshot.viewer, { op: "machine.join", input: joinInput("", roomId) }, now, gateOpts);

  const [name, setName] = useState("");
  const [roomId, setRoomId] = useState<RoomId>(() => {
    // Prefer Private whenever the viewer can join there (including behind a passkey or Ask) so an owner never
    // accidentally joins a machine into a shared Room.
    if (gateFor(PRIVATE_ROOM_ID).kind !== "deny") return PRIVATE_ROOM_ID;
    const room =
      rooms.find((each) => gateFor(each.id).kind === "allow") ??
      rooms.find((each) => gateFor(each.id).kind !== "deny");
    return room?.id ?? PRIVATE_ROOM_ID;
  });
  const [join, setJoin] = useState<Join>({ status: "form", error: null });
  // The new machine is often the one that opens this dialog, so its OS is the first guess.
  const [os, setOs] = useState<JoinOs>(() => (navigator.userAgent.includes("Windows") ? "windows" : "unix"));
  const gate = gateFor(roomId);
  const ready = join.status === "form" && gate.kind !== "deny";

  const mint = async () => {
    setJoin({ status: "sending" });
    try {
      const result = await run("machine.join", joinInput(name.trim(), roomId));
      if (result.ok) setJoin({ status: "shown", ...result.data });
      // The store shows the Ask notice; close so a second click cannot open a duplicate Ask.
      else if ("askId" in result) onClose();
      else setJoin({ status: "form", error: resultNotice(result) });
    } catch (error) {
      setJoin({ status: "form", error: String(error) });
    }
  };

  const command = join.status === "shown" ? JOIN_COMMAND[os](origin, join.token) : null;
  const landed = join.status === "shown" ? graph.rooms.get(join.roomId) : undefined;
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
            <Button type="submit" form={FORM_ID} variant="primary" disabled={!ready}>
              Make join command
            </Button>
          </>
        )
      }
    >
      {command !== null && join.status === "shown" ? (
        <div className="ops-panel">
          <p>
            Run this on the new machine. It shows only once and works until {when(join.expiresAt)}. The
            machine lands in {landed ? roomLabel(graph, landed) : join.roomId}.
          </p>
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
          id={FORM_ID}
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) void mint();
          }}
        >
          <Field
            label="Name (optional)"
            value={name}
            maxLength={80}
            placeholder="studio"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <div className="new-card-section">
            <span className="label">Room</span>
            <div className="room-pills" role="group" aria-label="Room">
              {rooms.map((room) => (
                <button
                  key={room.id}
                  type="button"
                  className={cx("room-pill", "new-card-room")}
                  aria-pressed={room.id === roomId}
                  onClick={() => setRoomId(room.id)}
                >
                  <RoomSwatch room={room} />
                  <span className="clip">{roomLabel(graph, room)}</span>
                </button>
              ))}
            </div>
          </div>
          <p className="matrix-note">
            {roomId === PRIVATE_ROOM_ID
              ? "A machine in Private has no Wires: only owners reach it until you move it or give it a Wire."
              : "The machine takes the Wires of its Room."}
          </p>
          {gate.kind !== "allow" && <GateTag gate={gate} />}
          {join.status === "form" && join.error !== null && (
            <p className="matrix-alert" role="alert">
              {join.error}
            </p>
          )}
        </form>
      )}
    </Dialog>
  );
}
