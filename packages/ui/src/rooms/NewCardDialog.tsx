// `+ New Card`: one card of a chosen kind in a chosen Room (`card.create`, no machine). A new card starts in Private,
// so it has no Wires until it moves or gets one.
import type { CardId, Graph, RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { RoomSwatch } from "./EntityText.tsx";
import { cardFace, kindLabel } from "./face.ts";
import { PRIVATE_ROOM_ID, mapRooms } from "./model.ts";
import { roomLabel } from "./MoveTo.tsx";
import { glyph } from "./RoomCard.tsx";
import type { useRooms } from "./store.ts";

/**
 * The kinds that an edge plugin serves with no machine and no setup (packages/edge/src/v3/shared/kinds.ts), with the
 * body each one reads. Limit: the browser gets no list of creatable kinds from the Worker; revisit when `/api/state`
 * lists the card kinds of the installed plugins. `Other` makes any kind with a plain body.
 */
const PRESETS = {
  "secret-store": (title: string) => ({ title }),
  "value-store": (title: string) => ({ title }),
  // The `files` plugin decodes `hostname` (null: not published) and an optional `name` of up to 200 characters.
  file: (title: string) => ({ hostname: null, title, name: title.slice(0, 200) }),
  site: (title: string) => ({ hostname: null, title, name: title.slice(0, 200) }),
} as const satisfies Record<string, (title: string) => Record<string, unknown>>;
type Preset = keyof typeof PRESETS;
const PRESET_KINDS = Object.keys(PRESETS) as Preset[];
const OTHER = "other";
type Choice = Preset | typeof OTHER;

/** `CardKind` of the core ops. */
const CARD_KIND = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_NAME = 80;

/** The icon of a kind, as its card face draws it. */
const kindGlyph = (kind: string) =>
  glyph(cardFace({ id: kind as CardId, kind, roomId: PRIVATE_ROOM_ID, placeId: null, body: {} }).icon);

export interface NewCardDialogProps {
  readonly graph: Graph;
  readonly run: ReturnType<typeof useRooms>["run"];
  /** Opens the new card's panel. */
  readonly onCreated: (cardId: CardId) => void;
  readonly onClose: () => void;
}

export function NewCardDialog({ graph, run, onCreated, onClose }: NewCardDialogProps) {
  const [choice, setChoice] = useState<Choice>("secret-store");
  const [other, setOther] = useState("");
  const [name, setName] = useState("");
  const [roomId, setRoomId] = useState<RoomId>(PRIVATE_ROOM_ID);
  const [alert, setAlert] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const kind = choice === OTHER ? other.trim() : choice;
  const badKind = choice === OTHER && kind !== "" && !CARD_KIND.test(kind);
  const ready = name.trim() !== "" && kind !== "" && !badKind && !sending;

  const create = async () => {
    setSending(true);
    const title = name.trim();
    const created = await run("card.create", {
      kind,
      roomId,
      placeId: null,
      body: choice === OTHER ? { title } : PRESETS[choice](title),
    });
    setSending(false);
    if (created.ok) {
      onClose();
      onCreated(created.data.cardId);
    } else setAlert(resultNotice(created));
  };

  return (
    <Dialog
      open
      onClose={onClose}
      heading="New Card"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!ready} onClick={() => void create()}>
            Create card
          </Button>
        </>
      }
    >
      <form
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
            error={badKind ? "Use lowercase letters, digits and -, starting with a letter." : null}
          />
        )}
        <Field
          label="Name"
          value={name}
          maxLength={MAX_NAME}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <div className="new-card-section">
          <span className="label">Room</span>
          <div className="room-pills" role="group" aria-label="Room">
            {mapRooms(graph).map((room) => (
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
            ? "A card in Private has no Wires: only you reach it until you move it or give it a Wire."
            : "The card takes the Wires of its Room."}
        </p>
        {alert !== null && (
          <p className="matrix-alert" role="alert">
            {alert}
          </p>
        )}
      </form>
    </Dialog>
  );
}
