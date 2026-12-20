import { visibleZones } from "./pipeline.ts";
import { Infrastructure } from "../../panels/Infrastructure.tsx";
// The choice for a drop on the map: shown when more than one plugin takes it, or when its choice needs a machine, a
// hostname or a port. The highest-priority choice is picked first; Deploy runs it and shows its progress.
import {
  HOSTNAME as PORT_HOSTNAME,
  type CardId,
  type Graph,
  type Room,
  type RoomId,
} from "@kitshn/core/client";
import { useRef, useState } from "react";
import { uploadNotice, type UploadNotice } from "../../lib/plugin-op.ts";
import { UploadMessage } from "../../rooms/UploadMessage.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Field } from "../../primitives/Field.tsx";
import { checkSiteLink } from "../AutomaticLink.tsx";
import { SiteOutcome, useSiteAddress } from "./SiteAddress.tsx";
import { DropPreview } from "./DropPreview.tsx";
import "./make-it.css";
import { DropApproval, DropFailed, DropReview } from "./deploy.ts";
import type { DropCandidate, DropField, DropFormat, DropInput, DropOps, DropResult } from "./types.ts";
import { RoomSelect } from "../RoomDirectory.tsx";
import { selectedPath } from "../../primitives/room-path.tsx";
import "./drop.css";

/** A hostname that a card can claim: lower-case DNS labels with at least one dot, and a top label that starts with a letter. */
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_TITLE = 80;
const FORM_ID = "drop-form";

export interface DropDialogProps {
  readonly graph?: Graph;
  readonly storageBound?: boolean;
  readonly demo?: boolean;
  readonly formats?: readonly DropFormat[];
  readonly candidates: readonly DropCandidate[];
  readonly fromPicker?: boolean;
  /** The Room under the drop. */
  readonly roomId: RoomId;
  /** The Rooms the person may pick instead; none hides the picker. */
  readonly rooms?: readonly Room[];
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
  graph,
  storageBound,
  candidates: original,
  demo,
  roomId: dropRoomId,
  fromPicker,
  rooms,
  publicRooms,
  audienceComplete,
  ops,
  onDone,
  onClose,
}: DropDialogProps) {
  const [repair, setRepair] = useState<"domains" | "storage">();
  const [repaired, setRepaired] = useState(false);
  const zones = graph ? visibleZones(graph) : undefined;
  const candidates =
    repaired || storageBound ? original.map((choice) => choice.afterStorageRepair ?? choice) : original;
  const first = candidates.find((choice) => choice.unavailable === undefined) ?? candidates[0];
  const [chosenId, setChosenId] = useState(first?.id ?? "");
  const [hint, setHint] = useState<string>();
  const [hover, setHover] = useState<string>();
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
  const reviewed = !demo && !!choice?.staticSite && !choice.unavailable;
  const address = useSiteAddress(
    ops,
    reviewed ? roomId : null,
    draft.hostname.trim() || choice?.suggestHostnames?.(choice.defaultTitle, zones)[0],
    sending || stuck,
    choice?.noIndex,
  );
  const [completion, setCompletion] = useState<{
    route: NonNullable<DropResult["route"]>;
    link: string | null;
  }>();
  if (completion)
    return <SiteOutcome route={completion.route} initialLink={completion.link} ops={ops} onClose={onClose} />;
  if (choice === undefined) return null;
  if (repair)
    return (
      <Dialog
        key="repair"
        open
        heading="Infrastructure"
        className="drop-dialog"
        onClose={() => setRepair(undefined)}
      >
        <Infrastructure
          focus={repair}
          onStorageReady={() => setRepaired(true)}
          onReturn={() => setRepair(undefined)}
        />
      </Dialog>
    );
  const hostname = reviewed ? (address.hostname ?? "") : draft.hostname;
  const changeHost = (hostname: string) => {
    setDraft({ ...draft, hostname });
    if (reviewed) address.setHost?.(hostname);
  };
  const problems = problemsOf(choice, { ...draft, hostname });
  const site = choice.id === "files:site";
  const upload = site
    ? "Site"
    : choice.id === "files:file"
      ? "File"
      : choice.plugin === "files"
        ? "upload"
        : null;
  const unaddressed = hostname.trim() === "";
  const suggestions =
    (unaddressed || (reviewed && address.mode === "custom")) && problems.title === undefined
      ? (choice
          .suggestHostnames?.(draft.title, zones)
          .filter((host) => host !== hostname && HOSTNAME.test(host)) ?? [])
      : [];
  const addresses = suggestions.map((host) => (
    <Button
      key={host}
      size="sm"
      className="drop-suggestion"
      disabled={sending || stuck}
      onClick={() => {
        changeHost(host);
        addressField.current?.focus();
      }}
    >
      Use <span className="mono">{host}</span>
    </Button>
  ));
  const ready =
    address.ready &&
    choice.unavailable === undefined &&
    Object.keys(problems).length === 0 &&
    !sending &&
    !stuck;
  const shown = (field: DropField) => (tried ? (problems[field] ?? null) : null);

  const nextDraft = (next: DropCandidate) => ({
    ...draftOf(next),
    ...(titleEdited ? { title: draft.title } : {}),
  });
  const choose = (next: DropCandidate) => {
    if (next === choice) return;
    if (sending || stuck || (next.unavailable !== undefined && !next.afterStorageRepair)) return;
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
      hostname: hostname.trim() || null,
      ...(address.review ? { addressReview: address.review } : {}),
      port: port === "" ? null : Number(port),
    };
    try {
      const result = approval
        ? await approval.check()
        : await choice.run(input, { ...ops, progress: setProgress });
      if (result.route) {
        setProgress("Checking this browser");
        const link = await checkSiteLink(ops, result.route).catch(() => null);
        setCompletion({ route: result.route, link });
        onDone(
          link
            ? { ...result, releaseState: "confirmed", notice: "Site published." }
            : { ...result, notice: "Site uploaded. Check the address before sharing." },
          choice,
        );
      } else {
        onDone(result, choice);
        onClose();
      }
    } catch (error) {
      setApproval(error instanceof DropApproval ? error : null);
      setAlert(
        error instanceof DropReview
          ? error
          : (uploadNotice(error) ?? (error instanceof Error ? error.message : String(error))),
      );
      setStuck(error instanceof DropFailed);
      if (!(error instanceof DropFailed)) address.refresh?.();
      setProgress(null);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog
      open
      busy={sending}
      onClose={() => {
        if (!sending) onClose();
      }}
      heading={fromPicker ? "New Card" : "Drop on the map"}
      className="drop-dialog"
      footer={
        <>
          {address.audience && (
            <strong id="drop-site-audience" className="site-audience" role="status">
              {address.audience}
            </strong>
          )}
          <Button onClick={onClose} disabled={sending}>
            {stuck ? "Close" : "Cancel"}
          </Button>
          <Button
            type="submit"
            form={FORM_ID}
            aria-describedby={address.audience ? "drop-site-audience" : undefined}
            variant="primary"
            disabled={
              sending ||
              (stuck && !approval) ||
              choice.unavailable !== undefined ||
              (!approval && !address.ready)
            }
          >
            {sending
              ? "Deploying…"
              : approval
                ? "Check approval"
                : reviewed
                  ? address.mode === "save"
                    ? "Save Site"
                    : "Publish Site"
                  : `Deploy ${choice.label}`}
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
                    aria-disabled={(each.unavailable !== undefined && !each.afterStorageRepair) || undefined}
                    aria-describedby={`drop-hint-${index}`}
                    disabled={sending || stuck}
                    onPointerEnter={(event) => {
                      if (event.pointerType === "mouse") setHover(each.id);
                    }}
                    onPointerLeave={(event) => {
                      if (event.pointerType === "mouse") setHover(undefined);
                    }}
                    onFocus={() => setHint(each.id)}
                    onBlur={() => setHint(undefined)}
                    onClick={(event) => {
                      event.currentTarget.focus();
                      choose(each);
                    }}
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
              <div key={each.id} id={`drop-hint-${index}`} hidden={(hover ?? hint ?? choice.id) !== each.id}>
                <p className="drop-description">{each.description}</p>
                {each.unavailable && each.unavailable !== choice.unavailable && (
                  <p className="drop-description">{each.unavailable}</p>
                )}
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
        {choice.unavailable !== undefined && (
          <p className="matrix-alert" role="alert">
            {choice.unavailable}
          </p>
        )}
        {!demo && choice.afterStorageRepair && (
          <Button disabled={sending || stuck} onClick={() => setRepair("storage")}>
            Review Site storage
          </Button>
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
        {address.controls}
        {shows(choice, "hostname") && (!reviewed || address.mode === "custom") && (
          <Field
            ref={addressField}
            label={
              reviewed
                ? "Custom address"
                : choice.needsInput.includes("hostname")
                  ? "Address"
                  : "Address (optional)"
            }
            value={hostname}
            className="mono"
            placeholder="app.example.com"
            disabled={sending || stuck}
            {...(site && !choice.unavailable && shown("hostname") === null
              ? { "aria-describedby": "drop-site-address" }
              : {})}
            onChange={(event) => changeHost(event.target.value.toLowerCase())}
            error={shown("hostname")}
          />
        )}
        {site && !choice.unavailable && (!reviewed || address.mode === "custom") && (
          <>
            {!demo && (
              <div>
                <Button size="sm" disabled={sending || stuck} onClick={() => setRepair("domains")}>
                  Publishing domains
                </Button>
              </div>
            )}
            {addresses.length > 1 ? (
              <details className="drop-domains">
                <summary>Suggested addresses ({addresses.length})</summary>
                <div className="drop-section">{addresses}</div>
              </details>
            ) : (
              addresses
            )}
            <p className="drop-description" id="drop-site-address">
              {unaddressed && reviewed
                ? "Enter an address in a connected domain."
                : unaddressed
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
        {rooms !== undefined && rooms.length > 0 && (
          <div className="drop-section">
            <span className="label">Room</span>
            <RoomSelect rooms={rooms} value={roomId} onChange={setRoomId} disabled={sending || stuck} />
          </div>
        )}
        {upload && !reviewed && !choice.unavailable && rooms && (
          <p role="status" className="drop-description">
            {publicRooms?.has(roomId)
              ? `Public · Everyone can view this ${upload}.`
              : !audienceComplete
                ? `This map cannot verify who can view this ${upload}. It may be public. Check Room access before deploying.`
                : `In ${selectedPath(rooms, roomId) ?? "this Room"}, this ${upload} inherits existing access. To publish publicly, add Everyone at VIEW on the card.`}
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
