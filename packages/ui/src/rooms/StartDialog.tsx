// `+` > Put a page online, and Run an app: a file or a folder in a chosen Room. The drop dialog then shows what kitshn
// makes of it, as for a drop on the map, so nothing goes online from here.
import type { Graph, RoomId } from "@kitshn/core/client";
import { useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { GateTag } from "./ActionGate.tsx";
import { publicRoomIds } from "./model.ts";
import { RoomSelect } from "./RoomDirectory.tsx";
import type { RoomsSnapshot } from "./source.ts";
import { useCardRoom } from "./useCardRoom.ts";

const STARTS = {
  page: { heading: "Put a page online", takes: "An HTML page, a document, a picture or a whole site." },
  app: { heading: "Run an app", takes: "A Compose file, or a folder with a Compose file or a Dockerfile." },
} as const;
export type Start = keyof typeof STARTS;
export const startHeading = (start: Start) => STARTS[start].heading;

export interface StartDialogProps {
  readonly start: Start;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  readonly onPick: (
    files: readonly File[],
    roomId: RoomId,
    onError: (message: string) => void,
  ) => Promise<void>;
  readonly onClose: () => void;
}

export function StartDialog({ start, graph, snapshot, now, onPick, onClose }: StartDialogProps) {
  const { rooms, roomId, setRoomId, gate } = useCardRoom(graph, snapshot, now);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const canPick = !reading && gate !== null && gate.kind !== "deny";
  const picker = (label: string) => ({
    hidden: true,
    type: "file",
    disabled: !canPick,
    "aria-label": label,
    onChange: (event: { target: HTMLInputElement }) => {
      const files = [...(event.target.files ?? [])];
      event.target.value = "";
      if (files.length === 0 || !canPick || roomId === null) return;
      setError(null);
      setReading(true);
      void onPick(files, roomId, setError).finally(() => setReading(false));
    },
  });
  return (
    <Dialog
      open
      busy={reading}
      onClose={onClose}
      heading={startHeading(start)}
      footer={
        <Button disabled={reading} onClick={onClose}>
          Cancel
        </Button>
      }
    >
      <div className="form">
        <div className="new-card-section">
          <span className="label">Room</span>
          <RoomSelect rooms={rooms} value={roomId} onChange={setRoomId} disabled={reading} />
        </div>
        {roomId !== null && publicRoomIds(graph, now).has(roomId) && (
          <p className="everyone-danger" role="note">
            This Room is public: anyone on the internet will see it.
          </p>
        )}
        {gate && gate.kind !== "allow" && <GateTag gate={gate} />}
        <p className="start-takes">{STARTS[start].takes}</p>
        <div className="start-picks">
          <Button variant="primary" disabled={!canPick} onClick={() => folder.current?.click()}>
            <Icon name="folder" />
            Choose folder
          </Button>
          <Button variant="primary" disabled={!canPick} onClick={() => file.current?.click()}>
            <Icon name="file" />
            Choose file
          </Button>
        </div>
        <input {...picker("A folder")} ref={folder} webkitdirectory="" />
        <input {...picker("A file")} ref={file} />
        {reading && <p role="status">Reading…</p>}
        {error !== null && (
          <p role="alert" className="matrix-alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
