// The choice for a drop on the map: shown when more than one plugin takes it, or when its choice needs a machine, a
// hostname or a port. The highest-priority choice is picked first; Deploy runs it and shows its progress.
import { HOSTNAME as PORT_HOSTNAME, type CardId, type RoomId } from "@kitshn/core/client";
import { useRef, useState } from "react";
import { uploadNotice, type UploadNotice } from "../../lib/plugin-op.ts";
import { UploadMessage } from "../../rooms/UploadMessage.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Field } from "../../primitives/Field.tsx";
import { DropPreview } from "./DropPreview.tsx";
import "./make-it.css";
import { DropApproval, DropFailed, DropReview } from "./deploy.ts";
import type { DropCandidate, DropField, DropFormat, DropInput, DropOps, DropResult } from "./types.ts";
import "./drop.css";

/** A hostname that a card can claim: lower-case DNS labels with at least one dot, and a top label that starts with a letter. */
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_TITLE = 80;
const FORM_ID = "drop-form";

export interface DropDialogProps {
  readonly formats?: readonly DropFormat[];
  readonly candidates: readonly DropCandidate[];
  readonly fromPicker?: boolean;
  /** The Room under the drop. */
  readonly roomId: RoomId;
  /** The Rooms the person may pick instead; none hides the picker. */
  readonly rooms?: readonly { readonly id: RoomId; readonly name: string }[];
  readonly audienceComplete?: boolean;
  readonly publicRooms?: ReadonlySet<RoomId>;
  readonly ops: DropOps;
  readonly onDone: (result: DropResult, choice: DropCandidate) => void;
  readonly onClose: () => void;
}

const shows = (choice: DropCandidate, field: DropField) =>
  choice.needsInput.includes(field) || (choice.optionalInput ?? []).includes(field);

interface Draft {
  readonly title: string;
  readonly machineId: CardId | null;
  readonly hostname: string;
  readonly port: string;
}

const draftOf = (choice: DropCandidate | undefined): Draft => ({
  title: choice?.defaultTitle ?? "",
  machineId: choice?.machines?.length === 1 ? (choice.machines[0]?.id ?? null) : null,
  hostname: choice?.defaultHostname ?? "",
  port: choice?.defaultPort === undefined ? "" : String(choice.defaultPort),
});

/** The problems of a draft for a choice, by field; empty when it can run. */
function problemsOf(choice: DropCandidate, draft: Draft): Partial<Record<DropField, string>> {
  const out: Partial<Record<DropField, string>> = {};
  const title = draft.title.trim();
  if (title === "") out.title = "Give it a name.";
  else if (title.length > MAX_TITLE) out.title = `At most ${MAX_TITLE} characters.`;
  if (choice.needsInput.includes("machine") && draft.machineId === null) out.machine = "Pick a machine.";
  const hostname = draft.hostname.trim();
  if (choice.needsInput.includes("hostname") && hostname === "") out.hostname = "Give it an address.";
  else if (hostname !== "" && !(choice.plugin === "localhost" ? PORT_HOSTNAME : HOSTNAME).test(hostname))
    out.hostname = "Use a lower-case name such as app.example.com.";
  const port = draft.port.trim();
  const portNumber = Number(port);
  if (choice.needsInput.includes("port") && port === "") out.port = "Give the port.";
  else if (port !== "" && (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535))
    out.port = "A port is a number from 1 to 65535.";
  return out;
}

const fieldNames: Record<DropField, string> = {
  title: "name",
  machine: "machine",
  hostname: "address",
  port: "port",
  room: "Room",
};

export function DropDialog({
  formats,
  candidates,
  roomId: dropRoomId,
  fromPicker,
  rooms,
  publicRooms,
  audienceComplete,
  ops,
  onDone,
  onClose,
}: DropDialogProps) {
  const first = candidates.find((choice) => choice.unavailable === undefined) ?? candidates[0];
  const [chosenId, setChosenId] = useState(first?.id ?? "");
  const [hint, setHint] = useState<string>();
  const [draft, setDraft] = useState<Draft>(() => draftOf(first));
  const addressField = useRef<HTMLInputElement>(null);
  const [roomId, setRoomId] = useState(dropRoomId);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | UploadNotice | null>(null);
  /** Shows the problems only after a first Deploy, so a fresh dialog is not all red. */
  const [tried, setTried] = useState(false);
  /** The person typed a name, so another choice keeps it instead of its own default. */
  const [titleEdited, setTitleEdited] = useState(false);
  /** Pending or unconfirmed work must not restart from card creation. */
  const [approval, setApproval] = useState<DropApproval | null>(null);
  const [stuck, setStuck] = useState(false);

  const choice = candidates.find((each) => each.id === chosenId) ?? first;
  if (choice === undefined) return null;
  const problems = problemsOf(choice, draft);
  const site = choice.id === "files:site";
  const upload = site
    ? "Site"
    : choice.id === "files:file"
      ? "File"
      : choice.plugin === "files"
        ? "upload"
        : null;
  const unaddressed = draft.hostname.trim() === "";
  const suggestions =
    unaddressed && problems.title === undefined
      ? (choice.suggestHostnames?.(draft.title).filter((host) => HOSTNAME.test(host)) ?? [])
      : [];
  const addresses = suggestions.map((host) => (
    <Button
      key={host}
      size="sm"
      className="drop-suggestion"
      disabled={sending || stuck}
      onClick={() => {
        setDraft({ ...draft, hostname: host });
        addressField.current?.focus();
      }}
    >
      Use <span className="mono">{host}</span>
    </Button>
  ));
  const ready = choice.unavailable === undefined && Object.keys(problems).length === 0 && !sending && !stuck;
  const shown = (field: DropField) => (tried ? (problems[field] ?? null) : null);

  const nextDraft = (next: DropCandidate) => ({
    ...draftOf(next),
    ...(titleEdited ? { title: draft.title } : {}),
  });
  const choose = (next: DropCandidate) => {
    setHint(next.id);
    if (next === choice) return;
    if (sending || stuck || next.unavailable !== undefined) return;
    setChosenId(next.id);
    setDraft(nextDraft(next));
    setAlert(null);
    setTried(false);
  };

  const deploy = async () => {
    setTried(true);
    if (!ready && (!approval || sending)) return;
    setSending(true);
    setAlert(null);
    setProgress("Starting");
    const port = draft.port.trim();
    const input: DropInput = {
      title: draft.title.trim(),
      roomId,
      machineId: draft.machineId,
      hostname: draft.hostname.trim() === "" ? null : draft.hostname.trim(),
      port: port === "" ? null : Number(port),
    };
    try {
      const result = approval
        ? await approval.check()
        : await choice.run(input, { ...ops, progress: setProgress });
      onDone(result, choice);
      onClose();
    } catch (error) {
      setApproval(error instanceof DropApproval ? error : null);
      setAlert(
        error instanceof DropReview
          ? error
          : (uploadNotice(error) ?? (error instanceof Error ? error.message : String(error))),
      );
      setStuck(error instanceof DropFailed);
      setProgress(null);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!sending) onClose();
      }}
      heading={fromPicker ? "New Card" : "Drop on the map"}
      className="drop-dialog"
      footer={
        <>
          <Button onClick={onClose} disabled={sending}>
            {stuck ? "Close" : "Cancel"}
          </Button>
          <Button
            type="submit"
            form={FORM_ID}
            variant="primary"
            disabled={sending || (stuck && !approval) || choice.unavailable !== undefined}
          >
            {sending ? "Deploying…" : approval ? "Check approval" : `Deploy ${choice.label}`}
          </Button>
        </>
      }
    >
      <form
        id={FORM_ID}
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          void deploy();
        }}
      >
        {formats?.length ? (
          <details className="drop-formats">
            <summary>
              <span className="label">Make it</span> <span>Other formats ({formats.length})</span>
            </summary>
            <ul>
              {formats.map(({ label, input, status }, i) => (
                <li key={i}>
                  <strong>{label}</strong>
                  <span>{status}</span>
                  <p>{input}</p>
                </li>
              ))}
            </ul>
          </details>
        ) : (
          candidates.length > 1 && <span className="label">Make it</span>
        )}
        {candidates.length > 1 ? (
          <div className="drop-section">
            <div className="drop-choices" role="group" aria-label="Make it">
              {candidates.map((each, index) => {
                const selected = each === choice;
                const issues = selected ? problems : problemsOf(each, nextDraft(each));
                const fields = (Object.keys(issues) as DropField[]).map((field) => fieldNames[field]);
                return (
                  <Button
                    key={each.id}
                    pressed={selected}
                    className="drop-choice"
                    aria-disabled={each.unavailable !== undefined || undefined}
                    aria-describedby={`drop-hint-${index}`}
                    disabled={sending || stuck}
                    onPointerEnter={(event) => {
                      if (event.pointerType === "mouse") setHint(each.id);
                    }}
                    onPointerLeave={(event) => {
                      if (event.pointerType === "mouse") setHint(undefined);
                    }}
                    onFocus={() => setHint(each.id)}
                    onBlur={() => setHint(undefined)}
                    onClick={() => choose(each)}
                  >
                    {each.label}
                    <small>
                      {each.unavailable
                        ? "Unavailable"
                        : fields.length
                          ? `Needs ${fields.join(", ")}`
                          : "Available"}
                    </small>
                  </Button>
                );
              })}
            </div>
            {candidates.map((each, index) => (
              <div key={each.id} id={`drop-hint-${index}`} hidden={(hint ?? choice.id) !== each.id}>
                <p className="drop-description">{each.description}</p>
                {each.unavailable && <p className="drop-description">{each.unavailable}</p>}
              </div>
            ))}
          </div>
        ) : (
          <p className="drop-description">
            <strong>{choice.label}</strong> · {choice.description}
          </p>
        )}
        {choice.preview && <DropPreview preview={choice.preview} />}
        {choice.note !== undefined && <p className="drop-note">{choice.note}</p>}
        {choice.unavailable !== undefined && candidates.length === 1 && (
          <p className="matrix-alert" role="alert">
            {choice.unavailable}
          </p>
        )}
        <Field
          label="Name"
          value={draft.title}
          maxLength={MAX_TITLE}
          disabled={sending || stuck}
          autoFocus
          onChange={(event) => {
            setTitleEdited(true);
            setDraft({ ...draft, title: event.target.value });
          }}
          error={shown("title")}
        />
        {shows(choice, "machine") && (choice.machines?.length ?? 0) > 0 && (
          <div className="drop-section">
            <span className="label">Machine</span>
            <div className="room-pills" role="group" aria-label="Machine">
              {(choice.machines ?? []).map((machine) => (
                <button
                  key={machine.id}
                  type="button"
                  className="room-pill"
                  aria-pressed={machine.id === draft.machineId}
                  disabled={sending || stuck}
                  onClick={() => setDraft({ ...draft, machineId: machine.id })}
                >
                  <span className="clip">{machine.name}</span>
                </button>
              ))}
            </div>
            {shown("machine") !== null && <span className="field-error">{shown("machine")}</span>}
          </div>
        )}
        {shows(choice, "hostname") && (
          <Field
            ref={addressField}
            label={choice.needsInput.includes("hostname") ? "Address" : "Address (optional)"}
            value={draft.hostname}
            className="mono"
            placeholder="app.example.com"
            disabled={sending || stuck}
            {...(site && !choice.unavailable && shown("hostname") === null
              ? { "aria-describedby": "drop-site-address" }
              : {})}
            onChange={(event) => setDraft({ ...draft, hostname: event.target.value.toLowerCase() })}
            error={shown("hostname")}
          />
        )}
        {site && !choice.unavailable && (
          <>
            {addresses.length > 1 ? (
              <details className="drop-domains">
                <summary>Suggested addresses ({addresses.length})</summary>
                <div className="drop-section">{addresses}</div>
              </details>
            ) : (
              addresses
            )}
            <p className="drop-description" id="drop-site-address">
              {unaddressed
                ? "Leave the address blank to save the Site without a web link."
                : "Address availability has not been checked."}
            </p>
          </>
        )}
        {shows(choice, "port") && (
          <Field
            label={choice.needsInput.includes("port") ? "Port" : "Port (optional)"}
            value={draft.port}
            inputMode="numeric"
            className="mono"
            disabled={sending || stuck}
            onChange={(event) => setDraft({ ...draft, port: event.target.value })}
            error={shown("port")}
          />
        )}
        {rooms !== undefined && rooms.length > 1 && (
          <div className="drop-section">
            <span className="label">Room</span>
            <div className="room-pills" role="group" aria-label="Room">
              {rooms.map((room) => (
                <button
                  key={room.id}
                  type="button"
                  className="room-pill"
                  aria-pressed={room.id === roomId}
                  disabled={sending || stuck}
                  onClick={() => setRoomId(room.id)}
                >
                  <span className="clip">{room.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {upload && !choice.unavailable && rooms && (
          <p role="status" className="drop-description">
            {publicRooms?.has(roomId)
              ? `Public · Everyone can view this ${upload}.`
              : !audienceComplete
                ? `This map cannot verify who can view this ${upload}. It may be public. Check Room access before deploying.`
                : `In ${rooms.find((room) => room.id === roomId)?.name ?? "this Room"}, this ${upload} inherits existing access. To publish publicly, add Everyone at VIEW on the card.`}
          </p>
        )}
        {progress !== null && (
          <p className="drop-progress" role="status">
            {progress}
          </p>
        )}
        {alert !== null && (
          <p className={approval ? "drop-note" : "matrix-alert"} role={approval ? "status" : "alert"}>
            <UploadMessage notice={alert} />
          </p>
        )}
      </form>
    </Dialog>
  );
}
