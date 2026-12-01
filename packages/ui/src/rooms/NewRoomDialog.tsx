// `+ New Room`: a top-level Room with a name and its `public` flag (`room.create`).
import { useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Switch } from "../primitives/Toggle.tsx";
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
      const notice = resultNotice(
        await run("room.create", { name: name.trim(), parentRoomId: null, public: isPublic }),
      );
      if (notice === null) onClose();
      else setAlert(notice);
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
          label="Public · anyone can view"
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
