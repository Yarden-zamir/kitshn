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
    try {
      const created = await run("room.create", { name: name.trim(), parentRoomId: null });
      const share =
        created.ok && isPublic
          ? newWireCall(roomTarget(created.data.roomId), EVERYONE_MEMBER_ID, "view")
          : null;
      const notice =
        resultNotice(created) ??
        (share?.name === "wire.set" ? resultNotice(await run(share.name, share.input)) : null);
      if (notice === null) onClose();
      else setAlert(notice);
    } catch (error) {
      setAlert(String(error));
    }
    setSending(false);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      heading="New Room"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!ready} onClick={() => void create()}>
            Create Room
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
        <p className="matrix-note">A new Room has no Wires. Drag a Member onto it to give access.</p>
        {alert !== null && (
          <p className="matrix-alert" role="alert">
            {alert}
          </p>
        )}
      </form>
    </Dialog>
  );
}
