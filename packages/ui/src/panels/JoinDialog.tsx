// `+ Add machine` (Machines panel, `+ New` menu, ⌘K): `machine.join` mints a one-time join code for a new machine whose
// place card lands in the chosen Room, then shows the join command once, for Linux / macOS or for Windows, and follows
// the join live (join-progress.ts) until the machine is online, with an optional SSH step after.
import type { CardId, Graph, OpInput, PlaceLive, RoomId } from "@kitshn/core/client";
import { type ReactNode, useEffect, useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { RoomSwatch } from "../rooms/EntityText.tsx";
import { kernelGate } from "../rooms/impact.ts";
import { PRIVATE_ROOM_ID, mapRooms } from "../rooms/model.ts";
import { roomLabel } from "../rooms/MoveTo.tsx";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { RoomsStore } from "../rooms/store.ts";
import "./join-dialog.css";
import { type JoinStage, joinStage, joinStatus, progressAt, sshInstallCommand } from "./join-progress.ts";
import { when } from "./load.tsx";
import { joinCommand, windowsJoinCommand } from "./source.ts";

type Join =
  | { readonly status: "form"; readonly error: string | null }
  | { readonly status: "sending" }
  | {
      readonly status: "shown";
      readonly token: string;
      readonly expiresAt: number;
      readonly roomId: RoomId;
      readonly placeId: CardId;
    };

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
  /** Opens the new machine on the map; without it, the online step offers Done. */
  readonly onOpenMachine?: (placeId: CardId) => void;
  readonly onClose: () => void;
}

/** Asks for an optional name and a Room, then shows the join command once. Closing drops the code for good. */
export function JoinDialog({ graph, snapshot, now, run, origin, onOpenMachine, onClose }: JoinDialogProps) {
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
  const stage = join.status === "shown" ? joinStage(graph, snapshot.liveMachines, join.placeId) : null;
  const live = join.status === "shown" ? snapshot.liveMachines?.[join.placeId] : undefined;
  return (
    <Dialog
      open
      onClose={onClose}
      heading="Add a machine"
      footer={
        join.status === "shown" ? (
          stage === "online" && onOpenMachine !== undefined ? (
            <Button variant="primary" onClick={() => onOpenMachine(join.placeId)}>
              Open machine
            </Button>
          ) : stage === "online" ? (
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          ) : (
            <Button onClick={onClose}>Close</Button>
          )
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
      {command !== null && join.status === "shown" && stage !== null ? (
        <div className="ops-panel">
          <JoinProgress stage={stage} />
          <JoinCommand
            open={stage === "command"}
            intro={
              <>
                Remote commands run as the user who runs this installer. Keep the code private. Use it before{" "}
                {when(join.expiresAt)}. The machine lands in {landed ? roomLabel(graph, landed) : join.roomId}
                .
              </>
            }
          >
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
          </JoinCommand>
          {live !== undefined && <MachineOnline live={live} />}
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
              ? "Private inherits the Wires of the top Room, kitshn."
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

const STEPS: readonly { readonly label: string; readonly done: (stage: JoinStage) => boolean }[] = [
  { label: "Command ready", done: () => true },
  { label: "Machine registered", done: (stage) => stage !== "command" },
  { label: "Daemon connected", done: (stage) => stage === "online" },
  { label: "Online", done: (stage) => stage === "online" },
];

/** Re-renders every second until `stop`, so the bar creeps while a stage waits. */
function useTick(stop: boolean): number {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (stop) return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [stop]);
  return tick;
}

/**
 * The live steps and the bar. Within a stage the bar creeps toward its cap (`progressAt`); a real step jumps to the next
 * floor in 350 ms, and online sweeps to 100% in 400 ms, faster at the end (join-dialog.css).
 */
function JoinProgress({ stage }: { readonly stage: JoinStage }) {
  // When the dialog first saw this stage; React's "adjust state while rendering" keeps it in step with `stage`.
  // Once online, the bar stays at 100% if the daemon briefly drops while the dialog is still open.
  const [since, setSince] = useState(() => ({
    stage,
    at: Date.now(),
    jumped: false,
    wasOnline: stage === "online",
  }));
  if (since.stage !== stage)
    setSince({ stage, at: Date.now(), jumped: true, wasOnline: since.wasOnline || stage === "online" });
  const effectiveStage: JoinStage = since.wasOnline ? "online" : stage;
  const tick = useTick(effectiveStage === "online");
  const elapsed = Math.max(0, tick - since.at);
  const value = Math.round(progressAt(effectiveStage, elapsed));
  const current = STEPS.findIndex((step) => !step.done(effectiveStage));
  const status =
    since.wasOnline && stage !== "online"
      ? "The machine went offline; waiting for it to reconnect…"
      : joinStatus(effectiveStage, elapsed);
  const motion = effectiveStage === "online" ? "finish" : since.jumped && elapsed < 1000 ? "jump" : "creep";
  return (
    <div className="join-live">
      <div
        className="join-bar"
        role="progressbar"
        aria-label="Join progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={`${value}%: ${status}`}
      >
        <span className={cx("join-bar-fill", motion)} style={{ width: `${value}%` }} />
      </div>
      <ol className="join-steps">
        {STEPS.map((step, index) => {
          const state = step.done(effectiveStage) ? "done" : index === current ? "current" : "todo";
          return (
            <li key={step.label} className={cx("join-step", state)}>
              <span className="join-step-mark" aria-hidden="true">
                {state === "done" ? "✓" : index + 1}
              </span>
              <span>
                {step.label}
                <span className="sr-only">
                  {state === "done" ? ", done" : state === "current" ? ", now" : ""}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
      <p className="muted ops-meta" aria-live="polite">
        {status}
      </p>
    </div>
  );
}

/** The join command: open until the machine trades the code, then one row that shows it again on demand. */
function JoinCommand({
  open,
  intro,
  children,
}: {
  readonly open: boolean;
  readonly intro: ReactNode;
  readonly children: ReactNode;
}) {
  const [shown, setShown] = useState(false);
  if (open)
    return (
      <>
        <p>{intro}</p>
        {children}
      </>
    );
  return (
    <div className="join-command">
      <Button size="sm" aria-expanded={shown} onClick={() => setShown(!shown)}>
        {shown ? "Hide command" : "Show command"}
      </Button>
      {shown && children}
    </div>
  );
}

/** The online machine: its version, OS and plugins, then the optional SSH step until the SSH CA file matches. */
function MachineOnline({ live }: { readonly live: PlaceLive }) {
  const ssh = sshInstallCommand(live.os);
  return (
    <>
      <div className="join-online">
        <span className="ops-meta mono">
          kitshn {live.version} · {live.os}
        </span>
        {live.plugins.length > 0 && (
          <div className="ops-row" aria-label="Plugins">
            {live.plugins.map((plugin) => (
              <Tag key={plugin} tone="plain">
                {plugin}
              </Tag>
            ))}
          </div>
        )}
      </div>
      {live.sshReady === true && (
        <p className="join-ssh ready">
          <span className="join-step-mark" aria-hidden="true">
            ✓
          </span>
          The SSH certificate authority matches. Run kitshn status on the machine to check the SSH server.
        </p>
      )}
      {live.sshReady === false && (
        <div className="join-ssh">
          <span className="label">Optional: SSH</span>
          <p className="ops-meta">
            SSH uses the daemon’s OS account. This command makes the SSH server trust kitshn. {ssh.where}
          </p>
          <p className="ops-meta">
            If a different administrator runs setup, use a trusted kitshn binary and add <code>--data</code>{" "}
            with the full path to the daemon user’s data folder.
          </p>
          <pre className="mono ops-secret" aria-label="SSH install command">
            {ssh.command}
          </pre>
          <div className="ops-row">
            <CopyButton text={ssh.command} label="Copy the SSH install command" />
          </div>
        </div>
      )}
    </>
  );
}
