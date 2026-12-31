// `+ New Room`: a top-level Room, created together with its Everyone Wire when Public is on.
// The dialog closes at once: the map draws the new Room as a ghost until the Worker answers, and a refusal shows as the
// map notice.
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { EVERYONE_MEMBER_ID } from "./model.ts";
import { organize } from "./organize.ts";
import type { RoomsStore } from "./store.ts";

const MAX_NAME = 80;
const FORM_ID = "new-room-form";

export interface NewRoomDialogProps {
  readonly store: Pick<RoomsStore, "run" | "runBatch" | "setNotice">;
  readonly onClose: () => void;
}

export function NewRoomDialog({ store, onClose }: NewRoomDialogProps) {
  const [name, setName] = useState("");
  const [isPublic, setPublic] = useState(false);
  const ready = name.trim() !== "";

  const create = () => {
    const title = name.trim();
    onClose();
    if (isPublic) {
      void organize(store, {
        name: title,
        parentRoomId: null,
        cards: [],
        promoteWireIds: [],
        wires: [
          {
            who: EVERYONE_MEMBER_ID,
            level: "view",
            ops: null,
            asks: null,
            endsAt: null,
            needsPasskey: false,
          },
        ],
      });
    } else
      void store.runBatch([{ name: "room.create", input: { name: title, parentRoomId: null } }], {
        click: true,
      });
  };

  return (
    <Dialog
      open
      onClose={onClose}
      heading="New Room"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={FORM_ID} variant="primary" disabled={!ready}>
            Create Room
          </Button>
        </>
      }
    >
      <form
        id={FORM_ID}
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) create();
        }}
      >
        <Field
          label="Name"
          value={name}
          maxLength={MAX_NAME}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <Switch
          label="Public · a Wire for Everyone to view"
          checked={isPublic}
          onChange={(event) => setPublic(event.target.checked)}
        />
        <p className="matrix-note">
          {isPublic
            ? "Anyone on the internet can view this Room and every card in it. Creating it gives you no extra access."
            : "A new Room inherits the Wires of the top Room, kitshn. Drag a Member onto it to give access."}
        </p>
      </form>
    </Dialog>
  );
}
