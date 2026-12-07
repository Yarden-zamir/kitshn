// `+ New Room`: a top-level Room with a name (`room.create`), and with Public on, a full-level `view` Wire of `everyone`.
import { roomTarget } from "@kitshn/core/client";
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Switch } from "../primitives/Toggle.tsx";
import { newWireCall } from "./apply.ts";
import { EVERYONE_MEMBER_ID } from "./model.ts";
import type { useRooms } from "./store.ts";

const MAX_NAME = 80;
const FORM_ID = "new-room-form";

export interface NewRoomDialogProps {
  readonly run: ReturnType<typeof useRooms>["run"];
  readonly onClose: () => void;
}

export function NewRoomDialog({ run, onClose }: NewRoomDialogProps) {
  const [name, setName] = useState("");
  const [isPublic, setPublic] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const ready = name.trim() !== "" && !sending;

  const create = async () => {
    setSending(true);
    setAlert(null);
    try {
      const created = await run("room.create", { name: name.trim(), parentRoomId: null });
      if (created.ok) {
        const share = isPublic
          ? newWireCall(roomTarget(created.data.roomId), EVERYONE_MEMBER_ID, "view")
          : null;
        if (share?.name === "wire.set") await run(share.name, share.input);
        // The Room exists now, so the dialog closes either way: the store shows a refused or asked Wire as its notice,
        // and a second click would make a second Room.
        onClose();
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
          if (ready) void create();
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
        {alert !== null && (
          <p className="matrix-alert" role="alert">
            {alert}
          </p>
        )}
      </form>
    </Dialog>
  );
}
