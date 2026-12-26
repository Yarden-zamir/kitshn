// `+ Add machine` (Machines panel, `+ New` menu, ⌘K): `machine.join` mints a one-time join code for a new machine whose
// place card lands in the chosen Room, then shows the join command once, for Linux / macOS or for Windows, and follows
// the join live (join-progress.ts) until the machine is online, with an optional SSH step after. "Connect again" on a
// machine is the same dialog for a card that exists: another computer takes it over.
import type { Card, CardId, Graph, OpInput, PlaceLive, RoomId } from "@kitshn/core/client";
import { type ReactNode, useEffect, useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Segmented, type SegmentedOption } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { GateTag } from "../rooms/ActionGate.tsx";
import { CardChip } from "../rooms/EntityText.tsx";
import { RoomSelect } from "../rooms/RoomDirectory.tsx";
import { cardFace } from "../rooms/face.ts";
import { NOT_HERE } from "../rooms/placement.ts";
import { gateOptionsOf, kernelGate } from "../rooms/impact.ts";
import { PRIVATE_ROOM_ID, mapRooms } from "../rooms/model.ts";
import { roomLabel } from "../rooms/MoveTo.tsx";
import type { RoomsSnapshot } from "../rooms/source.ts";
import type { RoomsStore } from "../rooms/store.ts";
import "./join-dialog.css";
import {
  type JoinStage,
  joinStage,
  joinStatus,
  machineKey,
  progressAt,
  sshInstallCommand,
} from "./join-progress.ts";
import { when } from "./load.tsx";
import { joinCommand, windowsJoinCommand } from "./source.ts";

type Join =
  | { readonly status: "form"; readonly error: string | null }
  | { readonly status: "sending" }
  /** The old computer is cut off, and there is no code. */
  | { readonly status: "cut"; readonly noCode: string }
  | {
      readonly status: "shown";
      readonly token: string;
      readonly expiresAt: number;
      readonly roomId: RoomId;
      readonly placeId: CardId;
      /** The key that the card had before the code (`joinStage`); only when the machine connects again. */
      readonly oldKey?: string | null;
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

/** What a cut off leaves to Cloudflare. */
const ADDRESSES_CLOSE = "Its public addresses close as soon as Cloudflare confirms, normally within seconds.";

/** The input of `machine.join`: Private is no `roomId` (the kernel's default), so it needs `control` on kitshn. */
const joinInput = (name: string, roomId: RoomId): OpInput<"machine.join"> => ({
  ...(name === "" ? {} : { name }),
  ...(roomId === PRIVATE_ROOM_ID ? {} : { roomId }),
});

/**
 * Whether the viewer may let another computer take over this machine, also behind an approval or a passkey. During a
 * Pause the dialog opens too, because the cut off still works.
 */
export const mayConnectAgain = (graph: Graph, snapshot: RoomsSnapshot, placeId: CardId, now: number) =>
  kernelGate(graph, snapshot.viewer, { op: "machine.join", input: { placeId, cutOff: true } }, now, {
    complete: snapshot.admin,
    pauseMode: snapshot.pauseMode,
  }).kind !== "deny";

/** Cutting off asks one person at most: a stolen computer cannot wait for several. */
const mayCutOff = (graph: Graph, snapshot: RoomsSnapshot, placeId: CardId, now: number) => {
  const call = { op: "machine.join", input: { placeId, cutOff: true } } as const;
  const gate = kernelGate(graph, snapshot.viewer, call, now, gateOptionsOf(snapshot));
  return gate.kind !== "deny" && !(gate.kind === "ask" && gate.several);
};

export interface JoinDialogProps {
  /** The machine that connects again; without it, a new machine joins. */
  readonly again?: Card | undefined;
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
export function JoinDialog(props: JoinDialogProps) {
  const { again, graph, snapshot, now, run, origin, onOpenMachine, onClose } = props;
  const rooms = mapRooms(graph);
  const gateOpts = gateOptionsOf(snapshot);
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
  const [cutOff, setCutOff] = useState(false);
  const input: OpInput<"machine.join"> =
    again === undefined
      ? joinInput(name.trim(), roomId)
      : { placeId: again.id, ...(cutOff ? { cutOff } : {}) };
  const gate =
    again === undefined
      ? gateFor(roomId)
      : kernelGate(graph, snapshot.viewer, { op: "machine.join", input }, now, gateOpts);
  const ready = join.status === "form" && gate.kind !== "deny";

  const mint = async () => {
    setJoin({ status: "sending" });
    const more = again === undefined ? {} : { oldKey: machineKey(again) };
    try {
      const result = await run("machine.join", input);
      if (result.ok) {
        const { token, noCode = "", ...made } = result.data;
        setJoin(token === null ? { status: "cut", noCode } : { status: "shown", token, ...made, ...more });
      }
      // The store shows the Ask notice; close so a second click cannot open a duplicate Ask.
      else if ("askId" in result) onClose();
      else setJoin({ status: "form", error: resultNotice(result) });
    } catch (error) {
      setJoin({ status: "form", error: String(error) });
    }
  };

  const command = join.status === "shown" ? JOIN_COMMAND[os](origin, join.token) : null;
  const landed = join.status === "shown" ? graph.rooms.get(join.roomId) : undefined;
  const stage =
    join.status === "shown" ? joinStage(graph, snapshot.liveMachines, join.placeId, join.oldKey) : null;
  const live = join.status === "shown" ? snapshot.liveMachines?.[join.placeId] : undefined;
  const title = again === undefined ? null : cardFace(again).title;
  const paused = snapshot.pauseMode !== "off";
  const connected = again !== undefined && snapshot.liveMachines?.[again.id] !== undefined;
  const missing =
    stage === "online" && again !== undefined
      ? [...graph.cards.values()].filter(
          (card) => card.placeId === again.id && snapshot.placements?.[card.id]?.missing,
        )
      : [];
  return (
    <Dialog
      open
      onClose={onClose}
      heading={title === null ? "Add a machine" : `Connect ${title} again`}
      footer={
        join.status === "cut" ? (
          <Button onClick={onClose}>Close</Button>
        ) : join.status === "shown" ? (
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
            <Button type="submit" form={FORM_ID} variant={cutOff ? "danger" : "primary"} disabled={!ready}>
              {cutOff ? "Cut off and make command" : "Make join command"}
            </Button>
          </>
        )
      }
    >
      {join.status === "cut" ? (
        <p className="join-text" role="status">
          {join.noCode}
        </p>
      ) : command !== null && join.status === "shown" && stage !== null ? (
        <div className="ops-panel">
          <JoinProgress
            stage={stage}
            waiting={
              title === null
                ? undefined
                : cutOff
                  ? `kitshn refuses the old computer now. ${ADDRESSES_CLOSE} ${title} is offline until you ${paused ? "resume kitshn and " : ""}run the command.`
                  : connected
                    ? `${title} stays connected until you run the command.`
                    : `${title} is offline until you run the command.`
            }
          />
          <JoinCommand
            open={stage === "command"}
            intro={
              <>
                Remote commands run as the user who runs this installer. Keep the code private. Use it before{" "}
                {when(join.expiresAt)}.{" "}
                {title === null
                  ? `The machine lands in ${landed ? roomLabel(graph, landed) : join.roomId}.`
                  : `The computer that runs it becomes ${title}.`}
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
          {stage !== "command" && live !== undefined && (
            <MachineOnline live={live}>
              {missing.length > 0 && (
                <div className="join-ssh">
                  <span className="label">{NOT_HERE}</span>
                  <p className="ops-meta">Deploy these apps again:</p>
                  <div className="ops-row">
                    {missing.map((card) => (
                      <CardChip key={card.id} card={card} />
                    ))}
                  </div>
                </div>
              )}
            </MachineOnline>
          )}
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
          {again !== undefined ? (
            <ConnectAgain
              card={again}
              connected={connected}
              paused={paused}
              mayCutOff={mayCutOff(graph, snapshot, again.id, now)}
              cutOff={cutOff}
              onCutOff={setCutOff}
            />
          ) : (
            <>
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
                <RoomSelect rooms={rooms} value={roomId} onChange={setRoomId} />
              </div>
              <p className="matrix-note">
                {roomId === PRIVATE_ROOM_ID
                  ? "Private inherits the Wires of the top Room, kitshn."
                  : "The machine takes the Wires of its Room."}
              </p>
            </>
          )}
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

/** What happens to the machine, and the choice for a computer that somebody else may hold. */
function ConnectAgain(props: {
  readonly card: Card;
  readonly connected: boolean;
  readonly paused: boolean;
  readonly mayCutOff: boolean;
  readonly cutOff: boolean;
  readonly onCutOff: (cutOff: boolean) => void;
}) {
  const { card, connected, paused, mayCutOff, cutOff, onCutOff } = props;
  const { title } = cardFace(card);
  return (
    <>
      <p className="join-text">
        You get one command. The computer that runs it becomes <strong>{title}</strong>, with the same Room,
        access, apps and history.
      </p>
      <p className="join-text">
        {connected && !cutOff && `${title} stays connected until then. `}
        Apps on the same computer keep running. On another computer, deploy them again.
      </p>
      {machineKey(card) !== null && mayCutOff && (
        <>
          <Switch
            label="Lost or stolen? Cut the old computer off now"
            checked={cutOff}
            onChange={(event) => onCutOff(event.currentTarget.checked)}
          />
          {cutOff && (
            <p className="matrix-alert">
              kitshn refuses the old computer at once. {ADDRESSES_CLOSE} {title} and its apps are offline
              until another computer joins{paused ? ", which needs you to resume kitshn first" : ""}.
            </p>
          )}
        </>
      )}
    </>
  );
}

const STEPS: readonly { readonly label: string; readonly done: (stage: JoinStage) => boolean }[] = [
  { label: "Command ready", done: () => true },
  { label: "Machine registered", done: (stage) => stage !== "command" },
  { label: "Daemon connected", done: (stage) => stage === "online" },
  { label: "Agent reported", done: (stage) => stage === "online" },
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
function JoinProgress({
  stage,
  waiting,
}: {
  readonly stage: JoinStage;
  /** The status line while the command waits, in place of the one for a new machine. */
  readonly waiting?: string | undefined;
}) {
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
      : effectiveStage === "command" && waiting !== undefined
        ? waiting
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
        <p className="join-text">{intro}</p>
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

/**
 * The online machine: its version, OS and plugins, what still needs a deploy, then the optional SSH step until the SSH
 * CA file matches.
 */
function MachineOnline({ live, children }: { readonly live: PlaceLive; readonly children: ReactNode }) {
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
      {children}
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
