// Every shared primitive in one overlay, for visual checks in both themes.
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Dot } from "../primitives/Dot.tsx";
import { Field } from "../primitives/Field.tsx";
import { Menu } from "../primitives/Menu.tsx";
import { OverlayPanel } from "../primitives/OverlayPanel.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Toast } from "../primitives/Toast.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";

export function Gallery({ onClose }: { readonly onClose: () => void }) {
  const [level, setLevel] = useState<"view" | "use" | "control">("use");
  const [on, setOn] = useState(true);
  const [checked, setChecked] = useState(false);
  const [name, setName] = useState("");
  const [dialog, setDialog] = useState(false);
  const [picked, setPicked] = useState("none");

  return (
    <OverlayPanel heading="Primitives" onClose={onClose}>
      <div className="gallery">
        <div className="gallery-row">
          <Button>Default</Button>
          <Button variant="primary">Primary</Button>
          <Button variant="danger">Danger</Button>
          <Button size="sm">Small</Button>
          <Button pressed>Pressed</Button>
          <Button disabled>Disabled</Button>
        </div>
        <Segmented
          label="Level"
          options={[
            { value: "view", label: "view" },
            { value: "use", label: "use" },
            { value: "control", label: "control" },
          ]}
          value={level}
          onChange={setLevel}
        />
        <div className="gallery-row">
          <Switch label="Public" checked={on} onChange={(event) => setOn(event.target.checked)} />
          <Checkbox
            label="Needs passkey"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
          />
        </div>
        <Field
          label="Room name"
          value={name}
          placeholder="Home lab"
          error={name.length > 20 ? "Keep it under 20 characters." : null}
          onChange={(event) => setName(event.target.value)}
        />
        <div className="gallery-row">
          <Tag>plain</Tag>
          <Tag tone="accent">accent</Tag>
          <Tag tone="green">approved</Tag>
          <Tag tone="coral">denied</Tag>
          <Tag tone="warning">pending</Tag>
          <Tag tone="info">info</Tag>
          <Tag tone="violet">control</Tag>
          <Tag tone="stone">expired</Tag>
        </div>
        <div className="gallery-row">
          <Dot state="online" /> online <Dot state="offline" /> offline <Dot state="unknown" /> unknown
        </div>
        <div className="gallery-row">
          <Tooltip content="Opens after 300 ms, or at once on focus.">
            <Button size="sm">Hover me</Button>
          </Tooltip>
          <Menu
            label="Card actions"
            items={[
              { id: "open", label: "Open", onSelect: () => setPicked("open") },
              { id: "move", label: "Move to Room…", onSelect: () => setPicked("move") },
              { id: "remove", label: "Remove", danger: true, onSelect: () => setPicked("remove") },
            ]}
          />
          <span className="muted">picked: {picked}</span>
          <Button size="sm" onClick={() => setDialog(true)}>
            Dialog
          </Button>
        </div>
        <Toast action={{ label: "Undo", onClick: () => {} }}>Moved riffle to Home lab</Toast>
      </div>
      <Dialog
        open={dialog}
        onClose={() => setDialog(false)}
        heading="Clear direct Wires?"
        footer={
          <>
            <Button onClick={() => setDialog(false)}>Keep</Button>
            <Button variant="primary" onClick={() => setDialog(false)}>
              Clear
            </Button>
          </>
        }
      >
        Moving a card into Private clears its direct Wires. You can undo it.
      </Dialog>
    </OverlayPanel>
  );
}
