// `New Screen…`: a card that shows the Rooms in its own way, such as on a kitchen display. Everybody who may make a card can
// make one. It starts with the places of the Screen that is open, if somebody wants that.
import { type CardId, KITSHN_ROOM_ID, PRIVATE_ROOM_ID, type Graph, type RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { linkForDisplay, onScreen, screenName } from "../lib/screens.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import { gateOptionsOf, kernelGate } from "./impact.ts";
import { mapRooms } from "./model.ts";
import { RoomSelect } from "./RoomDirectory.tsx";
import type { RoomsSnapshot, RoomsSource } from "./source.ts";
import type { RoomsStore } from "./store.ts";

const FORM_ID = "new-screen-form";
const newScreen = (name: string, roomId: RoomId) =>
  ({ name, roomId, placeId: null, capabilities: { screen: {} } }) as const;

export function NewScreenDialog({
  store,
  source,
  graph,
  snapshot,
  onShow,
  onSettings,
  onClose,
}: {
  readonly store: Pick<RoomsStore, "run" | "setNotice"> & { readonly reload: () => Promise<unknown> };
  readonly source: Pick<RoomsSource, "load" | "saveTiles">;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  /** The tiles of the open Screen, as this page shows them. */
  /** This device shows it from now on. */
  readonly onShow: (id: CardId) => void;
  /** Opens its card, with its views and its shares. */
  readonly onSettings: (id: CardId) => void;
  readonly onClose: () => void;
}) {
  const now = Date.now();
  const may = (roomId: RoomId) =>
    kernelGate(
      graph,
      snapshot.viewer,
      { op: "card.create", input: newScreen("Screen", roomId) },
      now,
      gateOptionsOf(snapshot),
    ).kind !== "deny";
  const [rooms] = useState(() => mapRooms(graph).filter(({ id }) => id !== KITSHN_ROOM_ID && may(id)));
  const [name, setName] = useState("");
  const [roomId, setRoomId] = useState<RoomId | null>(
    () => (rooms.find(({ id }) => id === PRIVATE_ROOM_ID) ?? rooms[0])?.id ?? null,
  );
  const [copies, setCopies] = useState(true);
  const [shows, setShows] = useState(false);
  const [made, setMade] = useState<CardId | null>(null);
  const [busy, setBusy] = useState(false);
  const title = name.trim();
  const ready = title !== "" && roomId !== null && !busy;

  const make = async () => {
    if (roomId === null) return;
    setBusy(true);
    const answer = await store.run("card.create", newScreen(title, roomId));
    if (!answer.ok) return setBusy(false);
    const { cardId } = answer.data;
    if (copies)
      try {
        // As they are now: somebody can have deleted a card since this page read them.
        const now = await source.load();
        const here = now.screens?.find(({ id }) => id === snapshot.screen?.id) ?? null;
        const { rooms: places, slots, windows, display } = onScreen(now, here).layout;
        await source.saveTiles({ rooms: places, slots, windows, display }, cardId);
      } catch (error) {
        store.setNotice(
          `${title} is here, but its tiles start empty: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    await store.reload();
    if (shows) onShow(cardId);
    setMade(cardId);
  };

  if (made !== null)
    return (
      <Dialog
        open
        onClose={onClose}
        heading={`${title} is ready`}
        footer={
          <>
            <Button
              onClick={() => {
                onClose();
                onSettings(made);
              }}
            >
              Its views and shares
            </Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <p>
          {shows
            ? `This device shows ${title} now. What you move here changes only ${title}.`
            : `This device still shows what it did. Open the link on the display that shall show ${title}.`}
        </p>
        <CopyButton
          text={linkForDisplay(made)}
          label={`Copy the link that shows ${title} without the bars of kitshn`}
          idle="Copy link for a display"
        />
      </Dialog>
    );

  return (
    <Dialog
      open
      onClose={onClose}
      heading="New Screen"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={FORM_ID} variant="primary" disabled={!ready}>
            {busy ? "Making it…" : "Make it"}
          </Button>
        </>
      }
    >
      <form
        id={FORM_ID}
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void make();
        }}
      >
        <p className="muted">
          A Screen shows the same Rooms and cards with places and views of its own, such as for a display in
          the kitchen.
        </p>
        <Field
          label="Name"
          value={name}
          maxLength={80}
          placeholder="Kitchen"
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        {rooms.length === 0 ? (
          <p role="alert">You may not make a card in any Room.</p>
        ) : (
          <div>
            <span className="label">Room of its card</span>
            <RoomSelect rooms={rooms} value={roomId} onChange={setRoomId} disabled={busy} />
            <p className="matrix-note">
              Whoever sees this card can choose the Screen. In Private, only the owners see it.
            </p>
          </div>
        )}
        <Checkbox
          label={`Start with the places of “${snapshot.screen ? screenName(snapshot.screen) : "this page"}”`}
          checked={copies}
          onChange={(event) => setCopies(event.target.checked)}
        />
        <Checkbox
          label="Show it on this device"
          checked={shows}
          onChange={(event) => setShows(event.target.checked)}
        />
      </form>
    </Dialog>
  );
}
