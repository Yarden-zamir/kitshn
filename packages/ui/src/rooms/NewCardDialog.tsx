// `+ New Card`: one card from a preset of capabilities in a chosen Room (`card.create`, no machine). Defaults to
// Private for owners, or the first Room the viewer can create in.
import type { CardId, Graph, JsonObject, RoomId } from "@kitshn/core/client";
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
import { cardFace, lookName } from "./face.ts";
import { kernelGate } from "./impact.ts";
import { PRIVATE_ROOM_ID, mapRooms, publicRoomIds } from "./model.ts";
import { roomLabel } from "./MoveTo.tsx";
import { glyph } from "./RoomCard.tsx";
import type { RoomsSnapshot } from "./source.ts";
import type { useRooms } from "./store.ts";

/**
 * The presets of a new card with no machine and no setup, each as the capabilities that it starts with: a UI shortcut,
 * since a card has no kind. Every card holds secrets and values; a vault adds their preview policy (`values_meta`).
 * `plain` is a card with no capability.
 */
const PRESETS = {
  vault: () => ({ values_meta: {} }),
  // The `files` plugin decodes `hostname` (null: not published) and an optional `name` of up to 200 characters.
  file: (title: string) => ({ workload: { driver: "site", hostname: null, file: title.slice(0, 200) } }),
  site: (title: string) => ({ workload: { driver: "site", hostname: null, name: title.slice(0, 200) } }),
  // `proxy.configure` adds the upstream and the key later.
  proxy: () => ({ proxy: {} }),
  plain: () => ({}),
} as const satisfies Record<string, (title: string) => Record<string, JsonObject>>;
type Choice = keyof typeof PRESETS;
const PRESET_LOOKS = Object.keys(PRESETS) as Choice[];
const MAX_NAME = 80;
const FORM_ID = "new-card-form";

/** Matches `isRelativePath` of packages/edge/src/v3/plugins/files.ts so a new File card accepts uploads. */
const isValidFileName = (name: string) =>
  name.length > 0 &&
  ![...name].some((char) => char === "\\" || char.charCodeAt(0) < 0x20 || char === "\u007f") &&
  !name.split("/").some((segment) => segment === "" || segment === "." || segment === "..");

/** The icon of a preset, as the face of its card draws it. */
const presetGlyph = (choice: Choice) =>
  glyph(
    cardFace({
      id: choice as CardId,
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      name: choice,
      icon: null,
      notes: "",
      links: [],
      tags: [],
      capabilities: Object.fromEntries(
        Object.entries(PRESETS[choice](choice) as Record<string, JsonObject>).map(([key, config]) => [
          key,
          { version: 1, config, grantedBy: null },
        ]),
      ),
    }).icon,
  );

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
  const gateFor = (targetRoomId: RoomId) =>
    kernelGate(
      graph,
      snapshot.viewer,
      kernelCall({
        name: "card.create",
        input: { name: "New card", roomId: targetRoomId, placeId: null, capabilities: {} },
      }),
      now,
      gateOpts,
    );

  const [choice, setChoice] = useState<Choice>("vault");
  const [name, setName] = useState("");
  const [roomId, setRoomId] = useState<RoomId>(() => {
    // Prefer Private whenever the viewer can create there (including behind a passkey or Ask) so an owner never
    // accidentally drops a new card into a shared Room.
    if (gateFor(PRIVATE_ROOM_ID).kind !== "deny") return PRIVATE_ROOM_ID;
    const room =
      rooms.find((each) => gateFor(each.id).kind === "allow") ??
      rooms.find((each) => gateFor(each.id).kind !== "deny");
    return room?.id ?? PRIVATE_ROOM_ID;
  });
  const [alert, setAlert] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const title = name.trim();
  const badFileName = choice === "file" && title !== "" && !isValidFileName(title);
  const gate = gateFor(roomId);
  const ready = title !== "" && !badFileName && gate.kind !== "deny" && !sending;

  const create = async () => {
    setSending(true);
    setAlert(null);
    try {
      const created = await run("card.create", {
        name: title,
        roomId,
        placeId: null,
        capabilities: PRESETS[choice](title),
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
          <span className="label">Preset</span>
          <div className="new-card-kinds" role="group" aria-label="Preset">
            {PRESET_LOOKS.map((each) => (
              <button
                key={each}
                type="button"
                className="new-card-kind"
                aria-pressed={choice === each}
                onClick={() => setChoice(each)}
              >
                <span className="new-card-kind-icon" aria-hidden="true">
                  {each === "plain" ? <Icon name="plus" /> : presetGlyph(each)}
                </span>
                <span className="clip">{lookName(each)}</span>
              </button>
            ))}
          </div>
        </div>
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
        {publicRoomIds(graph, now).has(roomId) && (
          <p className="everyone-danger" role="note">
            Everyone gains view: anyone on the internet sees this card, because its Room is public.
          </p>
        )}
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
