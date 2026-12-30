// The settings of a Screen, on the panel of its card: which views it offers, which one opens first, and whether a device that
// chose no Screen shows it. Each is one switch that somebody can see and change.
import {
  refusalMessage,
  type Card,
  type Graph,
  screenOf,
  type ScreenSettings as Settings,
} from "@kitshn/core/client";
import { useState } from "react";
import { chooseScreen, linkForDisplay } from "../lib/screens.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import { cardFace } from "./face.ts";
import { cardOpGate, gateOptionsOf } from "./impact.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { RoomsStore } from "./store.ts";
import "./screen-settings.css";

const CHANGED = refusalMessage({ reason: "settings-changed" });
/** Only what differs from the start is stored. kitshn keeps where the tiles are. */
const configOf = ({ views, first, start }: Settings) => ({
  ...(views === null ? {} : { views }),
  ...(first === null ? {} : { first }),
  ...(start ? { start } : {}),
});
/** With the version that this page read, so it never writes over what somebody else set since. */
const setScreen = (card: Card, settings: Settings): Call => ({
  name: "card.set_capability",
  input: {
    cardId: card.id,
    capability: "screen",
    config: configOf(settings),
    version: card.capabilities.screen!.version,
  },
});

export function ScreenSettings({
  card,
  graph,
  snapshot,
  now,
  views,
  store,
}: {
  readonly card: Card;
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly now: number;
  /** Every view that is there for this person. */
  readonly views: readonly {
    readonly id: string;
    readonly name: string;
    /** false: only whoever added it has it, unless the Screen names it here. Missing: every Screen has it. */
    readonly everywhere?: boolean;
  }[];
  readonly store: Pick<RoomsStore, "runBatch">;
}) {
  /** What somebody chose here and kitshn did not take, because another one changed the Screen meanwhile. */
  const [unsaved, setUnsaved] = useState<Partial<Settings> | null>(null);
  const saved = screenOf(card);
  if (saved === null) return null;
  const settings = { ...saved, ...unsaved };
  const fixed =
    cardOpGate(graph, snapshot.viewer, card, "control", "card.set_capability", now, gateOptionsOf(snapshot))
      .kind === "deny";
  const save = async (next: Partial<Settings>) => {
    const choice = { ...unsaved, ...next };
    const [result] = await store.runBatch([setScreen(card, { ...saved, ...choice })], { click: true });
    setUnsaved(result && "error" in result && result.error.message.startsWith(CHANGED) ? choice : null);
  };
  const { first, start } = settings;
  const byItself = views.filter(({ everywhere }) => everywhere !== false).map(({ id }) => id);
  // Only what the choice of views on this Screen has for everybody.
  const offered = settings.views ?? byItself;
  const nameOf = (id: string) => views.find((each) => each.id === id)?.name ?? "A view that is not here";
  const toggle = (id: string, on: boolean) => {
    const next = on ? [...offered, id] : offered.filter((each) => each !== id);
    const same = byItself.length === next.length && byItself.every((each) => next.includes(each));
    void save({
      views: same ? null : next,
      ...(first !== null && !next.includes(first) ? { first: null } : {}),
    });
  };
  const shown = snapshot.screen?.id === card.id;
  const name = cardFace(card).title;
  return (
    <section className="screen-settings" aria-label="Screen">
      <span className="label">Screen</span>
      <fieldset className="screen-views">
        <legend>Views on this Screen</legend>
        {[...new Set([...views.map(({ id }) => id), ...offered])].map((id) => (
          <Checkbox
            key={id}
            label={nameOf(id)}
            checked={offered.includes(id)}
            disabled={fixed || (offered.length === 1 && offered.includes(id))}
            onChange={(event) => toggle(id, event.target.checked)}
          />
        ))}
      </fieldset>
      <div className="settings-row">
        <span>Opens with</span>
        <Segmented
          label="Opens with"
          options={[
            { value: "", label: "Automatic" },
            ...offered.map((id) => ({ value: id, label: nameOf(id) })),
          ]}
          value={first ?? ""}
          disabled={fixed}
          onChange={(id) => void save({ first: id === "" ? null : id })}
        />
      </div>
      <p className="matrix-note">
        {offered.length === 1
          ? "It has one view, so that one opens."
          : first === null
            ? "Automatic: the List on a phone, the Map on a computer."
            : "A device that chose another view here keeps that one."}
      </p>
      <Switch
        label="Devices that chose no Screen show this one"
        checked={start}
        // Another one takes over, so there is always one. kitshn takes it from the one before.
        disabled={fixed || start}
        onChange={() => void save({ start: true })}
      />
      {unsaved && (
        <div className="settings-row" role="status">
          <span>Somebody changed this Screen meanwhile. What you chose is not saved yet.</span>
          <Button size="sm" variant="primary" onClick={() => void save({})}>
            Save mine
          </Button>
          <Button size="sm" onClick={() => setUnsaved(null)}>
            Keep theirs
          </Button>
        </div>
      )}
      <div className="screen-links">
        <Button size="sm" disabled={shown} onClick={() => chooseScreen(card.id)}>
          {shown ? "This device shows it" : "Show it on this device"}
        </Button>
        <CopyButton
          text={linkForDisplay(card.id)}
          label={`Copy the link that shows ${name} without the bars of kitshn`}
          idle="Copy link for a display"
        />
      </div>
    </section>
  );
}
