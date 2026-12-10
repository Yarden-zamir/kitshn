// `+ New Room`: a top-level Room with a name (`room.create`), and with Public on, a full-level `view` Wire of `everyone`.
// The dialog closes at once: the map draws the new Room as a ghost until the Worker answers, and a refusal shows as the
// map notice.
import { roomTarget } from "@kitshn/core/client";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { newWireCall } from "./apply.ts";
import { EVERYONE_MEMBER_ID } from "./model.ts";
import type { RoomsStore } from "./store.ts";

const MAX_NAME = 80;
const FORM_ID = "new-room-form";

export interface NewRoomDialogProps {
  readonly store: Pick<RoomsStore, "trackAction">;
  readonly onClose: () => void;
}

export function NewRoomDialog({ store, onClose }: NewRoomDialogProps) {
  const [name, setName] = useState("");
  const [isPublic, setPublic] = useState(false);
  const ready = name.trim() !== "";

  const create = () => {
    const title = name.trim();
    onClose();
    // One pending action for the Room and its Public Wire, so the ghost stays until both land.
    void store.trackAction(
      [{ kind: "create-room", name: title, parentRoomId: null, cardIds: [] }],
      async (tracked) => {
        const created = await tracked.run("room.create", { name: title, parentRoomId: null });
        if (!created.ok || !isPublic) return;
        const share = newWireCall(roomTarget(created.data.roomId), EVERYONE_MEMBER_ID, "view");
        if (share.name === "wire.set") await tracked.run(share.name, share.input);
      },
    );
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
            ? "It starts with a view Wire for Everyone: anyone on the internet sees it and every card in it. Only owners and you can change it."
            : "Only owners and you reach a new Room. Drag a Member onto it to give access."}
        </p>
      </form>
    </Dialog>
  );
}
