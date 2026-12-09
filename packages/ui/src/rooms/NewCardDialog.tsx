// `+ New Card`: one card of a chosen kind in a chosen Room (`card.create`, no machine). Defaults to Private for
// owners, or the first Room the viewer can create in.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import {
  BUILT_IN_CARD_KINDS,
  ENDPOINT_KIND,
  FILE_KIND,
  SECRET_STORE,
  SITE_KIND,
  VALUE_STORE,
} from "@kitshn/edge/kinds";
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { GateTag } from "./ActionGate.tsx";
import { kernelCall } from "./apply.ts";
import { RoomSwatch } from "./EntityText.tsx";
import { cardFace, kindLabel } from "./face.ts";
import { kernelGate } from "./impact.ts";
import { PRIVATE_ROOM_ID, mapRooms } from "./model.ts";
import { roomLabel } from "./MoveTo.tsx";
import { glyph } from "./RoomCard.tsx";
import type { RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";

/**
 * The kinds that an edge plugin serves with no machine and no setup (packages/edge/src/v3/shared/kinds.ts), with the
 * body each one reads. Limit: the browser gets no list of creatable kinds from the Worker; revisit when `/api/state`
 * lists the card kinds of the installed plugins. `Other` makes any non-built-in kind with a plain body.
 */
const PRESETS = {
  [SECRET_STORE]: (title: string) => ({ title }),
  [VALUE_STORE]: (title: string) => ({ title }),
  // The `files` plugin decodes `hostname` (null: not published) and an optional `name` of up to 200 characters.
  [FILE_KIND]: (title: string) => ({ hostname: null, title, name: title.slice(0, 200) }),
  [SITE_KIND]: (title: string) => ({ hostname: null, title, name: title.slice(0, 200) }),
  // The `endpoint` plugin reads `name` for its loopback mesh slug; `endpoint.configure` adds the config later.
  [ENDPOINT_KIND]: (title: string) => ({ name: title }),
} as const satisfies Record<string, (title: string) => Record<string, unknown>>;
type Preset = keyof typeof PRESETS;
const PRESET_KINDS = Object.keys(PRESETS) as Preset[];
const OTHER = "other";
type Choice = Preset | typeof OTHER;

/** `CardKind` of the core ops. */
const CARD_KIND = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_NAME = 80;
const FORM_ID = "new-card-form";

/** Matches `isRelativePath` of packages/edge/src/v3/plugins/files.ts so a new File card accepts uploads. */
const isValidFileName = (name: string) =>
  name.length > 0 &&
  ![...name].some((char) => char === "\\" || char.charCodeAt(0) < 0x20 || char === "\u007f") &&
  !name.split("/").some((segment) => segment === "" || segment === "." || segment === "..");

/** The icon of a kind, as its card face draws it. */
const kindGlyph = (kind: string) =>
  glyph(cardFace({ id: kind as CardId, kind, roomId: PRIVATE_ROOM_ID, placeId: null, body: {} }).icon);

export interface NewCardDialogProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly run: ReturnType<typeof useRooms>["run"];
  /** Opens the new card's panel and focuses its Room. */
  readonly onCreated: (cardId: CardId, roomId: RoomId) => void;
  readonly onClose: () => void;
}

export function NewCardDialog({ graph, snapshot, now, run, onCreated, onClose }: NewCardDialogProps) {
  const rooms = mapRooms(graph);
  const gateOpts = { complete: snapshot.admin, pauseMode: snapshot.pauseMode };
  const gateFor = (targetRoomId: RoomId, targetKind: string) =>
    kernelGate(
      graph,
      snapshot.viewer,
      kernelCall({
        name: "card.create",
        input: { kind: targetKind, roomId: targetRoomId, placeId: null, body: {} },
      }),
      now,
      gateOpts,
    );

  const [choice, setChoice] = useState<Choice>(SECRET_STORE);
  const [other, setOther] = useState("");
  const [name, setName] = useState("");
  const [roomId, setRoomId] = useState<RoomId>(() => {
    // Prefer Private whenever the viewer can create there (including behind a passkey or Ask) so an owner never
    // accidentally drops a new card into a shared Room.
    if (gateFor(PRIVATE_ROOM_ID, SECRET_STORE).kind !== "deny") return PRIVATE_ROOM_ID;
    const room =
      rooms.find((each) => gateFor(each.id, SECRET_STORE).kind === "allow") ??
      rooms.find((each) => gateFor(each.id, SECRET_STORE).kind !== "deny");
    return room?.id ?? PRIVATE_ROOM_ID;
  });
  const [alert, setAlert] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const kind = choice === OTHER ? other.trim() : choice;
  const title = name.trim();
  const badKind = choice === OTHER && kind !== "" && !CARD_KIND.test(kind);
  const reservedKind = choice === OTHER && kind !== "" && !badKind && BUILT_IN_CARD_KINDS.has(kind);
  const badFileName = choice === FILE_KIND && title !== "" && !isValidFileName(title);
  const gate = gateFor(roomId, kind || SECRET_STORE);
  const ready =
    title !== "" &&
    kind !== "" &&
    !badKind &&
    !reservedKind &&
    !badFileName &&
    gate.kind !== "deny" &&
    !sending;

  const create = async () => {
    setSending(true);
    setAlert(null);
    try {
      const created = await run("card.create", {
        kind,
        roomId,
        placeId: null,
        body: choice === OTHER ? { title } : PRESETS[choice](title),
      });
      if (created.ok) {
        onClose();
        onCreated(created.data.cardId, roomId);
      } else if ("askId" in created) {
        // The store already shows the Ask notice; close so a second click cannot open a duplicate Ask.
        onClose();
      } else {
        setAlert(resultNotice(created));
      }
    } catch (error) {
      setAlert(String(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      heading="New Card"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={FORM_ID} variant="primary" disabled={!ready}>
            Create card
          </Button>
        </>
      }
    >
      <form
        id={FORM_ID}
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void create();
        }}
      >
        <div className="new-card-section">
          <span className="label">Kind</span>
          <div className="new-card-kinds" role="group" aria-label="Kind">
            {[...PRESET_KINDS, OTHER].map((each) => (
              <button
                key={each}
                type="button"
                className="new-card-kind"
                aria-pressed={choice === each}
                onClick={() => setChoice(each as Choice)}
              >
                <span className="new-card-kind-icon" aria-hidden="true">
                  {each === OTHER ? <Icon name="plus" /> : kindGlyph(each)}
                </span>
                <span className="clip">{each === OTHER ? "Other kind" : kindLabel(each)}</span>
              </button>
            ))}
          </div>
        </div>
        {choice === OTHER && (
          <Field
            label="Kind name"
            value={other}
            maxLength={64}
            placeholder="my-plugin-card"
            className="mono"
            onChange={(event) => setOther(event.target.value)}
            error={
              badKind
                ? "Use lowercase letters, digits and -, starting with a letter."
                : reservedKind
                  ? `"${kind}" is a built-in kitshn kind; pick a preset above or use its tool.`
                  : null
            }
          />
        )}
        <Field
          label="Name"
          value={name}
          maxLength={MAX_NAME}
          autoFocus
          onChange={(event) => setName(event.target.value)}
          error={
            badFileName ? "File names cannot start or end with /, use \\, or contain . or .. segments." : null
          }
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
            ? "A card in Private has no Wires: only owners reach it until you move it or give it a Wire."
            : "The card takes the Wires of its Room."}
        </p>
        {gate.kind !== "allow" && <GateTag gate={gate} />}
        {alert !== null && (
          <p className="matrix-alert" role="alert">
            {alert}
          </p>
        )}
      </form>
    </Dialog>
  );
}
