// `New Screen…`: a card that shows the Rooms in its own way, such as on a kitchen display. Everybody who may make a card can
// make one. It starts with the places of the Screen that is open, if somebody wants that.
import { type CardId, KITSHN_ROOM_ID, PRIVATE_ROOM_ID, type Graph, type RoomId } from "@kitshn/core/client";
import { useState } from "react";
import { screenName } from "../lib/screens.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Checkbox } from "../primitives/Toggle.tsx";
import type { Layout } from "./grid.ts";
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
  layout,
  onMade,
  onClose,
}: {
  readonly store: Pick<RoomsStore, "run" | "setNotice"> & { readonly reload: () => Promise<unknown> };
  readonly source: Pick<RoomsSource, "saveTiles">;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  /** The tiles of the open Screen, as this page shows them. */
  readonly layout: Layout;
  /** `show`: this device shall show it. */
  readonly onMade: (id: CardId, show: boolean) => void;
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
  const [shows, setShows] = useState(true);
  const [busy, setBusy] = useState(false);
  const title = name.trim();
  const ready = title !== "" && roomId !== null && !busy;

  const make = async () => {
    if (roomId === null) return;
    setBusy(true);
    const made = await store.run("card.create", newScreen(title, roomId));
    if (!made.ok) return setBusy(false);
    const { cardId } = made.data;
    if (copies)
      try {
        const { rooms: places, slots, windows, display } = layout;
        await source.saveTiles({ rooms: places, slots, windows, display }, cardId);
      } catch (error) {
        store.setNotice(
          `${title} is here, but its tiles start empty: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    await store.reload();
    onMade(cardId, shows);
    onClose();
  };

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
              Whoever sees this card can choose the Screen. In Private that is only you and the owners.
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
